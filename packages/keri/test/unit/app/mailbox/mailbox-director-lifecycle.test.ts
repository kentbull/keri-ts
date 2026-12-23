import { call, type Operation, run, spawn } from "effection";
import { assertEquals, assertRejects, assertStrictEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert";
import type { Habery } from "../../../../src/app/identity/habbing.ts";
import { MailboxDirector, type MailboxDirectorOptions } from "../../../../src/app/mailbox/mailbox-director.ts";
import { MAILBOX_STREAM_IDLE_MS } from "../../../../src/app/mailbox/mailbox-stream.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import type { Mailboxer } from "../../../../src/db/mailbox/mailboxing.ts";
import { settle } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** A director at work in the scope of the test, as the runtime has one. */
function* serving(options: MailboxDirectorOptions): Operation<MailboxDirector> {
  const director = new MailboxDirector({} as Habery, options);
  yield* spawn(() => director.mailDo());
  return director;
}

/** Run a test's flow in one scope that the director lives in. */
function scoped(body: () => Operation<void>): () => Promise<void> {
  return async () => await run(body);
}

/** The first event, as text, or null when the stream ended. */
async function nextText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  const { value } = await reader.read();
  return value ? new TextDecoder().decode(value) : null;
}

Deno.test(
  "a mailbox stream serves mail stored while it is open and closes after a minute without any",
  scoped(function*() {
    const clock = new ManualRuntimeClock(), stored: string[] = [];
    const mailboxer = {
      *cloneTopicIter(_topic: string, from: number) {
        for (let idx = from; idx < stored.length; idx++) yield [idx, "", new TextEncoder().encode(stored[idx])];
      },
    } as unknown as Mailboxer;
    const director = yield* serving({ mailboxer, clock });
    const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
    yield* call(() => reader.read()); // The retry header.

    const header = nextText(reader);
    yield* settle();
    clock.advance(MAILBOX_STREAM_IDLE_MS - 1);
    stored.push("first");
    director.mail.append({ kind: "mailStored", topic: "aid/reply" });
    assertStringIncludes((yield* call(() => header))!, "id: 0");
    yield* call(() => nextText(reader));
    yield* call(() => nextText(reader)); // Payload and delimiter.

    let hasEnded = false;
    const end = nextText(reader).then((text) => {
      hasEnded = true;
      return text;
    });
    yield* settle();
    clock.advance(MAILBOX_STREAM_IDLE_MS - 1);
    yield* settle();
    assertEquals(hasEnded, false, "mail starts the minute again");
    clock.advance(1);
    assertEquals(yield* call(() => end), null);
    yield* director.close();
  }),
);

Deno.test(
  "a mailbox stream reads its store once, sleeps until mail comes, and ends before the store closes",
  scoped(function*() {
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
    const director = yield* serving({ mailboxer });
    const reader = director.streamMailbox("aid", { "/challenge": 0 }).getReader();
    yield* call(() => reader.read()); // The retry header.
    const finished = reader.read();

    yield* settle();
    assertEquals(reads, 1, "an empty topic is read once and then waited for");
    director.mail.append({ kind: "mailStored", topic: "aid/challenge" });
    yield* settle();
    assertEquals(reads, 2, "stored mail of its topic wakes it");
    director.mail.append({ kind: "mailStored", topic: "other/challenge" });
    yield* settle();
    assertEquals(reads, 2, "mail of another topic does not");

    yield* director.close();
    open = false;
    assertEquals(yield* call(() => finished), { value: undefined, done: true });
    assertThrows(() => director.streamMailbox("aid", { "/challenge": 0 }), Error, "closed");
  }),
);

Deno.test(
  "mailbox SSE provider clones only the event requested by HTTP demand",
  scoped(function*() {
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
    const director = yield* serving({ mailboxer });
    const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
    yield* call(() => reader.read()); // The retry header.
    assertEquals(cloned, 0); // Creating an unread response cannot scan the mailbox.
    yield* call(() => reader.read()); // The header requires exactly one stored event.
    assertEquals([cloned, returned], [1, 1]);
    yield* call(() => reader.read()); // Payload and delimiter each wait for a separate consumer read.
    yield* call(() => reader.read());
    assertEquals(cloned, 1);
    yield* call(() => reader.read());
    assertEquals(cloned, 2);
    yield* call(() => reader.cancel());
    yield* director.close();
  }),
);

Deno.test(
  "a mailbox stream reads no rows for its retry header and refuses an invalid cursor before it opens",
  scoped(function*() {
    let rows = 0;
    const mailboxer = {
      *cloneTopicIter(_topic: string, from: number) {
        rows++;
        yield [from, "", new Uint8Array(4 * 1024 ** 2 + 1)];
      },
    } as unknown as Mailboxer;
    const director = yield* serving({ mailboxer });
    const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
    assertEquals(new TextDecoder().decode((yield* call(() => reader.read())).value), "retry: 5000\n\n");
    assertEquals(rows, 0);
    yield* call(() => reader.read());
    assertEquals(rows, 1);
    yield* call(() => reader.cancel());
    assertEquals((yield* call(() => reader.read())).done, true);
    for (const idx of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assertThrows(() => director.streamMailbox("aid", { "/reply": idx }), ValidationError, "cursor");
    }
    assertEquals(rows, 1, "an invalid cursor cannot read storage");
    yield* director.close();
  }),
);

Deno.test(
  "a mailbox stream reports its store's failure to its reader",
  scoped(function*() {
    const failure = new Error("provider storage failure");
    const mailboxer = {
      *cloneTopicIter() {
        throw failure;
      },
    } as unknown as Mailboxer;
    const director = yield* serving({ mailboxer });
    const reader = director.streamMailbox("aid", { "/reply": 0 }).getReader();
    yield* call(() => reader.read());
    assertStrictEquals(yield* call(() => assertRejects(() => reader.read())), failure);
    yield* director.close();
  }),
);

Deno.test(
  "mail is copied to every open stream of its topic, and each reader ends alone",
  scoped(function*() {
    const stored: string[] = [];
    const mailboxer = {
      *cloneTopicIter(_topic: string, from: number) {
        for (let idx = from; idx < stored.length; idx++) yield [idx, "", new TextEncoder().encode(stored[idx])];
      },
    } as unknown as Mailboxer;
    const director = yield* serving({ mailboxer });
    const [first, second] = [0, 1].map(() => director.streamMailbox("aid", { "/reply": 0 }).getReader());
    for (const reader of [first, second]) yield* call(() => reader.read()); // The retry headers.
    const events = [first, second].map(nextText);
    yield* settle();
    stored.push("mail");
    director.mail.append({ kind: "mailStored", topic: "aid/reply" });
    for (const event of events) assertStringIncludes((yield* call(() => event))!, "id: 0");

    yield* call(() => first.cancel());
    assertEquals(yield* call(() => nextText(second)), "mail", "the other stream goes on");
    yield* director.close();
  }),
);

Deno.test("the end of the scope a director works in ends its streams, served or not", async () => {
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  await run(function*() {
    const director = yield* serving({ mailboxer: { *cloneTopicIter() {} } as unknown as Mailboxer });
    readers.push(director.streamMailbox("aid", { "/reply": 0 }).getReader());
    yield* call(() => readers[0].read()); // The retry header.
    void readers[0].read().catch(() => {});
    yield* settle();
    readers.push(director.streamMailbox("aid", { "/reply": 0 }).getReader());
  });
  for (const reader of readers) assertEquals((await reader.read()).done, true);
  await readers[1].cancel();
});
