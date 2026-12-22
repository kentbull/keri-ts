import { assertEquals, assertThrows } from "jsr:@std/assert";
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

Deno.test("Deck pulse beats when items are added and not when they are removed", () => {
  const deck = new Deck<number>();
  const beats = (act: () => unknown) => {
    const before = deck.pulse.count;
    act();
    return deck.pulse.count - before;
  };

  assertEquals(beats(() => deck.append(1)), 1);
  assertEquals(beats(() => deck.push(2)), 1);
  assertEquals(beats(() => deck.prepend(0)), 1);
  assertEquals(beats(() => deck.extend([3, 4])), 1);
  assertEquals(beats(() => deck.extend([])), 0);
  assertEquals(beats(() => deck.pull()), 0);
  assertEquals(beats(() => deck.pop()), 0);
  assertEquals(beats(() => deck.clear()), 0);
});
