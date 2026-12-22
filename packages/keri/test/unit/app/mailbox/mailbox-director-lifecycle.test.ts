import { assertEquals, assertRejects, assertStrictEquals, assertThrows } from "jsr:@std/assert";
import type { Habery } from "../../../../src/app/identity/habbing.ts";
import { MailboxDirector } from "../../../../src/app/mailbox/mailbox-director.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import type { Mailboxer } from "../../../../src/db/mailbox/mailboxing.ts";

Deno.test("mailbox director stops active stream polling before its store closes", async () => {
  let open = true;
  let polls = 0;
  const mailboxer = {
    *cloneTopicIter() {
      if (!open) {
        throw new Error("mailbox store polled after close");
      }
      polls += 1;
    },
  } as unknown as Mailboxer;
  const director = new MailboxDirector({} as Habery, { mailboxer });
  const stream = director.streamMailbox("aid", { "/challenge": 0 }, {
    idleTimeoutMs: null,
    pollIntervalMs: 1,
  });
  const reader = stream.getReader();
  await reader.read(); // The retry header.
  const finished = reader.read();

  await new Promise((resolve) => setTimeout(resolve, 5));
  await director.close();
  open = false;
  const pollsAtClose = polls;
  await new Promise((resolve) => setTimeout(resolve, 10));

  assertEquals(polls, pollsAtClose);
  assertEquals(await finished, { value: undefined, done: true });
  assertThrows(() => director.streamMailbox("aid", { "/challenge": 0 }), Error, "closed");
});

Deno.test("mailbox SSE provider clones only the event requested by HTTP demand", async () => {
  let cloned = 0;
  let returned = 0;
  const mailboxer = {
    *cloneTopicIter(_topic: string, start: number) {
      try {
        for (let idx = start; idx < 1000; idx++) {
          cloned++;
          yield [idx, "", new TextEncoder().encode(`message-${idx}`)];
        }
      } finally {
        returned++;
      }
    },
  } as unknown as Mailboxer;
  const director = new MailboxDirector({} as Habery, { mailboxer });
  const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
  await reader.read(); // The retry header.
  assertEquals(cloned, 0); // Creating an unread response cannot scan the mailbox.
  await reader.read(); // The header requires exactly one stored event.
  assertEquals([cloned, returned], [1, 1]);
  await reader.read(); // Payload and delimiter each wait for a separate consumer read.
  await reader.read();
  assertEquals(cloned, 1);
  await reader.read();
  assertEquals(cloned, 2);
  await reader.cancel();
  await director.close();
});

Deno.test("a mailbox stream reads no rows for its retry header and refuses an invalid cursor before it opens", async () => {
  let rows = 0;
  const mailboxer = {
    *cloneTopicIter(_topic: string, from: number) {
      rows++;
      yield [from, "", new Uint8Array(4 * 1024 ** 2 + 1)];
    },
  } as unknown as Mailboxer;
  const director = new MailboxDirector({} as Habery, { mailboxer });
  const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
  assertEquals(new TextDecoder().decode((await reader.read()).value), "retry: 5000\n\n");
  assertEquals(rows, 0);
  await reader.read();
  assertEquals(rows, 1);
  await reader.cancel();
  assertEquals((await reader.read()).done, true);
  for (const idx of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assertThrows(() => director.streamMailbox("aid", { "/reply": idx }), ValidationError, "cursor");
  }
  assertEquals(rows, 1, "an invalid cursor cannot read storage");
  await director.close();
});

Deno.test("a mailbox stream reports its store's failure to its reader", async () => {
  const failure = new Error("provider storage failure");
  const mailboxer = {
    *cloneTopicIter() {
      throw failure;
    },
  } as unknown as Mailboxer;
  const director = new MailboxDirector({} as Habery, { mailboxer });
  const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
  await reader.read();
  assertStrictEquals(await assertRejects(() => reader.read()), failure);
  await director.close();
});
