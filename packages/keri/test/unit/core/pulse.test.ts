import { assertEquals } from "jsr:@std/assert";
import { Pulse } from "../../../src/core/pulse.ts";

/** Run the microtasks queued so far. */
const flush = () => Promise.resolve();

Deno.test("Pulse counts each beat and resumes every waiter once, on a later microtask", async () => {
  const pulse = new Pulse();
  const resumed: string[] = [];
  pulse.sleep(() => resumed.push("a"));
  pulse.sleep(() => resumed.push("b"));

  pulse.beat();
  assertEquals(pulse.count, 1);
  assertEquals(resumed, [], "no waiter runs inside beat()");
  await flush();
  assertEquals(resumed, ["a", "b"]);

  pulse.beat();
  await flush();
  assertEquals([pulse.count, resumed.length], [2, 2]);
});

Deno.test("Pulse does not resume a cancelled waiter, before or after its beat", async () => {
  const pulse = new Pulse();
  let resumed = 0;
  pulse.sleep(() => resumed++)();
  const late = pulse.sleep(() => resumed++);
  pulse.beat();
  late();
  await flush();
  assertEquals(resumed, 0);
});
