import { run } from "effection";
import { assertEquals, assertRejects, assertStrictEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert";
import type { Habery } from "../../../../src/app/identity/habbing.ts";
import { MAILBOX_STREAM_IDLE_MS, MailboxDirector } from "../../../../src/app/mailbox/mailbox-director.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import type { Mailboxer } from "../../../../src/db/mailbox/mailboxing.ts";
import { flush } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** Let a stream that has work do it. */
const settled = () => run(flush);

/** The first event, as text, or null when the stream ended. */
async function nextText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  const { value } = await reader.read();
  return value ? new TextDecoder().decode(value) : null;
}

Deno.test("a mailbox stream serves mail stored while it is open and closes after a minute without any", async () => {
  const clock = new ManualRuntimeClock(), stored: string[] = [];
  const mailboxer = {
    *cloneTopicIter(_topic: string, from: number) {
      for (let idx = from; idx < stored.length; idx++) yield [idx, "", new TextEncoder().encode(stored[idx])];
    },
  } as unknown as Mailboxer;
  const director = new MailboxDirector({} as Habery, { mailboxer, clock });
  const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
  await reader.read(); // The retry header.

  const header = nextText(reader);
  await settled();
  clock.advance(MAILBOX_STREAM_IDLE_MS - 1);
  stored.push("first");
  director.mail.append({ kind: "mailStored", topic: "aid/reply" });
  assertStringIncludes((await header)!, "id: 0");
  await nextText(reader);
  await nextText(reader); // Payload and delimiter.

  let hasEnded = false;
  const end = nextText(reader).then((text) => {
    hasEnded = true;
    return text;
  });
  await settled();
  clock.advance(MAILBOX_STREAM_IDLE_MS - 1);
  await settled();
  assertEquals(hasEnded, false, "mail starts the minute again");
  clock.advance(1);
  assertEquals(await end, null);
  await director.close();
});

Deno.test("a mailbox stream reads its store once, sleeps until mail comes, and ends before the store closes", async () => {
  let open = true;
  let reads = 0;
  const mailboxer = {
    *cloneTopicIter() {
      if (!open) {
        throw new Error("mailbox store read after close");
      }
      reads += 1;
    },
  } as unknown as Mailboxer;
  const director = new MailboxDirector({} as Habery, { mailboxer });
  const reader = director.streamMailbox("aid", { "/challenge": 0 }).getReader();
  await reader.read(); // The retry header.
  const finished = reader.read();

  await settled();
  assertEquals(reads, 1, "an empty topic is read once and then waited for");
  director.mail.append({ kind: "mailStored", topic: "aid/challenge" });
  await settled();
  assertEquals(reads, 2, "stored mail of its topic wakes it");
  director.mail.append({ kind: "mailStored", topic: "other/challenge" });
  await settled();
  assertEquals(reads, 2, "mail of another topic does not");

  await director.close();
  open = false;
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
