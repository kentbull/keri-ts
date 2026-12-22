import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { httpClient } from "../../../support/http-client.ts";
import { outcomeOf } from "../../../support/poster-outcomes.ts";
/**
 * Exercise queued ordinary/stream delivery, forwarding wire and provider storage.
 * Alias resolution is exercised at Organizer; accepted endpoint records drive
 * routing through the supported Poster admission and completion operations.
 */
import { call, type Operation, run, spawn } from "effection";
import { assert, assertEquals, assertExists, assertRejects, assertStrictEquals, assertThrows } from "jsr:@std/assert";
import { createServer } from "node:net";
import {
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  MtrDex,
  parseBytes,
  SerderKERI,
  type Siger,
  Signer,
  Vrsn_1_0,
  Vrsn_2_0,
} from "../../../../../cesr/mod.ts";
import { Poster, UnsendableMessageError } from "../../../../src/app/delivery/forwarding.ts";
import { introduce, introductionMessages } from "../../../../src/app/delivery/introducing.ts";
import { createExchangeMessage } from "../../../../src/app/exchanges/exchange-messaging.ts";
import { DELEGATE_REQUEST_ROUTE } from "../../../../src/app/identity/delegating.ts";
import { type Hab } from "../../../../src/app/identity/habbing.ts";
import { Organizer, persistResolvedContact } from "../../../../src/app/identity/organizing.ts";
import { ForwardHandler } from "../../../../src/app/mailbox/forward-handler.ts";
import { MailboxDirector } from "../../../../src/app/mailbox/mailbox-director.ts";
import {
  mailboxQueryTopics,
  mailboxTopicKey,
  openMailboxerForHabery,
  updateMailboxRemoteCursor,
} from "../../../../src/app/mailbox/mailboxing.ts";
import { mailboxTopicForRoute } from "../../../../src/app/mailbox/topic-routing.ts";
import type { Reactor } from "../../../../src/app/protocol/reactor.ts";
import {
  createAgentRuntime,
  settleRuntimeIngress,
} from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { readCesrRequestBytes } from "../../../../src/app/transport/cesr-http.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";

import { TCPMessenger } from "../../../../src/app/transport/tcp-messenger.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { exchange as exchangeMessage } from "../../../../src/core/exchange/protocol-exchanging.ts";
import { CREDENTIAL_MAILBOX_TOPIC, DELEGATE_MAILBOX_TOPIC } from "../../../../src/core/mailbox/mailbox-topics.ts";
import { incept } from "../../../../src/core/protocol-eventing.ts";
import { EndpointRoles } from "../../../../src/core/roles.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import type { Mailboxer } from "../../../../src/db/mailbox/mailboxing.ts";

/** Run the real queue worker for a finite send-only forwarding fixture. */
function* deliverMessage(postman: Poster, hab: Hab, args: {
  recipient: string;
  message: Uint8Array;
  topic?: string;
}, reactor?: Reactor): Operation<{ deliveries: string[] }> {
  const worker = yield* spawn(() => postman.deliverDo());
  try {
    const evt = postman.send({
      src: hab.pre,
      dest: args.recipient,
      msg: args.message,
      topic: args.topic ?? "",
      replies: Boolean(reactor),
    }, new Deck());
    const outcome = yield* outcomeOf(postman, evt);
    if (outcome.kin === "failed") throw outcome.error;
    return outcome;
  } finally {
    yield* worker.halt();
  }
}

/** Test the production EXN constructor followed by ordinary queued transmission. */
function* deliverExchange(
  postman: Poster,
  hab: Hab,
  args: Omit<Parameters<typeof createExchangeMessage>[1], "dest"> & {
    recipient: string;
    topic?: string;
  },
) {
  const { serder, msg } = createExchangeMessage(hab, {
    ...args,
    dest: new Organizer(hab.db, null).resolveRecipient(args.recipient),
  });
  const outcome = yield* deliverMessage(postman, hab, {
    recipient: args.recipient,
    message: msg,
    topic: args.topic ?? mailboxTopicForRoute(args.route),
  });
  return { serder, deliveries: outcome.deliveries };
}

function makeExchangeSerder(
  route: string,
  payload: Record<string, unknown>,
  args: Parameters<typeof exchangeMessage>[2],
) {
  return exchangeMessage(route, payload, args)[0];
}

function makeEmbeddedExchangeMessage(
  route: string,
  payload: Record<string, unknown>,
  args: Parameters<typeof exchangeMessage>[2],
) {
  const [serder, attachments] = exchangeMessage(route, payload, args);
  return { serder, attachments };
}

const ACDC_FIXTURE_RAW = new TextEncoder().encode(
  "{\"v\":\"ACDC10JSON00018a_\",\"d\":\"EP5-9l2U6Nk4Tay7ZMmE2vMBbyst_wL-X-duR7_5fOYh\",\"i\":\"EAzyYT43995Tzhs4dobIxATUmE6u6MTS87zdeIUxVILK\",\"ri\":\"EC6A-9IZSURHyUHKN3kyabfwJPYeR9oQq2wcoIZAL8L2\",\"s\":\"ENLj1SXm-UWWAHjoBCSDK1XSvlZ0A-yehZFQbdbwBI4V\",\"a\":{\"d\":\"ECZxadZCtRi0BpLMb4JfTjLho40fR1BAkwOxQf2BmqJe\",\"i\":\"EJ0d1ke927FIzyF7M1xRb7n6DBhiOh4GPg8ZMZjvhbPg\",\"dt\":\"2026-06-07T02:23:37.535000+00:00\",\"role\":\"holder\"}}",
);

/** Proves KERIpy-compatible mailbox topic defaults for credential presentation routes. */
Deno.test("mailboxTopicForRoute routes IPEX exchanges to /credential", () => {
  assertEquals(mailboxTopicForRoute("/ipex/apply"), CREDENTIAL_MAILBOX_TOPIC);
  assertEquals(mailboxTopicForRoute("/ipex/offer"), CREDENTIAL_MAILBOX_TOPIC);
  assertEquals(mailboxTopicForRoute("/ipex/grant"), CREDENTIAL_MAILBOX_TOPIC);
  assertEquals(mailboxTopicForRoute("/ipex/admit"), CREDENTIAL_MAILBOX_TOPIC);
  assertEquals(mailboxTopicForRoute("/delegate/request"), DELEGATE_MAILBOX_TOPIC);
  assertEquals(mailboxTopicForRoute("/challenge/response"), "/challenge");
});

/** Proves sender-side `credential` and poll-side `/credential` share one mailbox key. */
Deno.test("mailboxTopicKey normalizes credential topic slash forms", () => {
  assertEquals(
    mailboxTopicKey("Erecipient", "credential"),
    mailboxTopicKey("Erecipient", CREDENTIAL_MAILBOX_TOPIC),
  );
});

/** Proves the EXN/mailbox recipient resolution order: prefix first, alias second. */
Deno.test("Organizer resolves exact contact aliases and raw AIDs", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `poster-resolve-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const local = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const remote = hby.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      persistResolvedContact(hby, remote.pre, {
        alias: "bob-contact",
        oobi: "http://example.test/oobi/bob/controller",
      });

      const organizer = new Organizer(hby.db, hby.signator);
      assertEquals(organizer.resolveRecipient(local.pre), local.pre);
      assertEquals(organizer.resolveRecipient("bob-contact"), remote.pre);
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves KERIpy-shaped alias failure messages for missing and ambiguous contacts. */
Deno.test("Organizer rejects missing and ambiguous contact aliases", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `poster-errors-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const remoteA = hby.makeHab("remote-a", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const remoteB = hby.makeHab("remote-b", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      persistResolvedContact(hby, remoteA.pre, { alias: "shared" });
      persistResolvedContact(hby, remoteB.pre, { alias: "shared" });

      const organizer = new Organizer(hby.db, hby.signator);
      assertThrows(
        () => organizer.resolveRecipient("missing"),
        Error,
        "no contact found with alias 'missing'",
      );
      assertThrows(
        () => organizer.resolveRecipient("shared"),
        Error,
        "multiple contacts match alias 'shared', use prefix instead",
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves runtime-owned mailbox sharing and durable `tops.` cursor semantics. */
Deno.test("Indirect runtime owns one shared Mailboxer and persists remote mailbox cursors", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `mailboxer-shared-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      const mailboxer = runtime.mailboxer;
      if (!mailboxer) {
        throw new Error("Expected indirect runtime mailboxer.");
      }
      assertEquals(runtime.mailboxDirector.mailboxer, mailboxer);
      assertEquals(runtime.postman.mbx, mailboxer);

      mailboxer.storeMsg(
        mailboxTopicKey(hab.pre, "/challenge"),
        new TextEncoder().encode("hello"),
      );
      assertEquals(
        mailboxer.tpcs.cntOn(mailboxTopicKey(hab.pre, "/challenge")),
        1,
      );

      assertEquals(
        mailboxQueryTopics(hby, hab.pre, "Bwitness", [
          "/challenge",
        ])["/challenge"],
        0,
      );
      assertEquals(
        mailboxQueryTopics(hby, hab.pre, "Bwitness", [
          CREDENTIAL_MAILBOX_TOPIC,
        ])[CREDENTIAL_MAILBOX_TOPIC],
        0,
      );

      updateMailboxRemoteCursor(hby, hab.pre, "Bwitness", "/challenge", 7);
      assertEquals(
        mailboxQueryTopics(hby, hab.pre, "Bwitness", [
          "/challenge",
        ])["/challenge"],
        8,
      );
      assertEquals(
        hby.db.tops.get([hab.pre, "Bwitness"])?.topics["/challenge"],
        7,
      );
      yield* runtime.close();
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves local runtimes stay mailbox-store-free unless callers opt in. */
Deno.test("Local runtime defaults to no provider mailbox store", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `mailboxer-local-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock);
      assertEquals(runtime.mailboxer, null);
      assertEquals(runtime.mailboxDirector.mailboxer, null);
      assertEquals(runtime.postman.mbx, null);
      yield* runtime.close();
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Concrete registry processors share the runtime cue flow and credential topic. */
Deno.test("Runtime composes concrete registry processors and registers /credential", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `runtime-vdr-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock);
      assertEquals(runtime.protocol.tvy, runtime.vdr!.tvy);
      assertEquals(runtime.protocol.vry, runtime.vdr!.vry);
      assertEquals(runtime.vdr!.cues, runtime.cues);
      assertEquals(
        runtime.mailboxDirector.registeredTopics().includes(CREDENTIAL_MAILBOX_TOPIC),
        true,
      );
      yield* runtime.close();
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves runtime-owned mailbox storage is closed by `runtime.close()`. */
Deno.test("Indirect runtime closes the mailboxer it opened", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `mailboxer-close-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      const mailboxer = runtime.mailboxer;
      if (!mailboxer) {
        throw new Error("Expected indirect runtime mailboxer.");
      }
      assertEquals(mailboxer.opened, true);
      yield* runtime.close();
      assertEquals(mailboxer.opened, false);
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves caller-injected mailbox storage remains caller-owned after runtime cleanup. */
Deno.test("Runtime close leaves injected mailboxers open", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `mailboxer-injected-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    let mailboxer: Mailboxer | undefined;
    try {
      mailboxer = yield* openMailboxerForHabery(hby);
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
        mailboxer,
      });
      assertEquals(runtime.mailboxer, mailboxer);
      assertEquals(mailboxer.opened, true);
      yield* runtime.close();
      assertEquals(mailboxer.opened, true);
    } finally {
      if (mailboxer?.opened) {
        yield* mailboxer.close();
      }
      yield* hby.close(true);
    }
  });
});

/** Proves mailbox-first EXN delivery preserves embedded CESR payloads on the wire. */
Deno.test("Queued exchanges carries embedded CESR attachments for delegation-style EXNs", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `poster-embeds-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      try {
        yield* settleRuntimeIngress(runtime, [
          recipient.makeLocScheme(
            "http://127.0.0.1:9123",
            recipient.pre,
            "http",
          ),
          recipient.makeEndRole(recipient.pre, EndpointRoles.mailbox, true),
        ]);

        const said = sender.kever?.said;
        if (!said) {
          throw new Error("Sender inception said is missing.");
        }
        const fn = hby.db.getFelFn(sender.pre, said);
        if (fn === null) {
          throw new Error("Sender first-seen ordinal is missing.");
        }
        const evt = hby.db.cloneEvtMsg(sender.pre, fn, said);
        const postman = new Poster(hby, runtime.mailboxer, null, runtime.http, runtime.clock, null);

        const { serder } = yield* deliverExchange(postman, sender, {
          recipient: recipient.pre,
          exchangeRecipient: null,
          route: DELEGATE_REQUEST_ROUTE,
          payload: { delpre: recipient.pre },
          embeds: { evt },
        });

        assertEquals(serder.route, DELEGATE_REQUEST_ROUTE);
        assertEquals(serder.ked?.rp, "");
        const stored = runtime.mailboxer?.getTopicMsgs(
          mailboxTopicKey(recipient.pre, DELEGATE_MAILBOX_TOPIC),
        ) ?? [];
        assertEquals(stored.length, 1);
        const delivered = new SerderKERI({ raw: stored[0]! });
        assertEquals(delivered.route, DELEGATE_REQUEST_ROUTE);
        assertEquals(delivered.ked?.rp, "");
        assertEquals(delivered.ked?.a, { delpre: recipient.pre });
        assertEquals(
          ((delivered.ked?.e as Record<string, unknown>)["evt"] as Record<
            string,
            unknown
          >)["i"],
          sender.pre,
        );

        // A workflow can retain the actual proposal while delivery borrows its exact signed bytes.
        const [prepared, paths] = exchangeMessage(DELEGATE_REQUEST_ROUTE, { delpre: recipient.pre }, {
          sender: sender.pre,
          recipient: recipient.pre,
          embeds: { evt },
        });
        const message = concatBytes(sender.endorse(prepared, { pipelined: false }), paths);
        const sent = yield* deliverMessage(postman, sender, {
          recipient: recipient.pre,
          message,
          topic: DELEGATE_MAILBOX_TOPIC,
        });
        assertEquals(sent.deliveries.length, 1);
        const preparedDelivery = runtime.mailboxer?.getTopicMsgs(
          mailboxTopicKey(recipient.pre, DELEGATE_MAILBOX_TOPIC),
        ) ?? [];
        assertEquals(preparedDelivery.length, 2);
        assertEquals(preparedDelivery[1], message);
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves IPEX delivery defaults to the credential mailbox topic without caller override. */
Deno.test("Queued exchanges defaults IPEX delivery to /credential", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `poster-ipex-topic-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      try {
        yield* settleRuntimeIngress(runtime, [
          recipient.makeLocScheme(
            "http://127.0.0.1:9126",
            recipient.pre,
            "http",
          ),
          recipient.makeEndRole(recipient.pre, EndpointRoles.mailbox, true),
        ]);

        const postman = new Poster(hby, runtime.mailboxer, null, runtime.http, runtime.clock, null);
        const { serder } = yield* deliverExchange(postman, sender, {
          recipient: recipient.pre,
          route: "/ipex/grant",
          payload: { m: "grant" },
        });

        assertEquals(serder.route, "/ipex/grant");
        const stored = runtime.mailboxer?.getTopicMsgs(
          mailboxTopicKey(recipient.pre, CREDENTIAL_MAILBOX_TOPIC),
        ) ?? [];
        assertEquals(stored.length, 1);
        assertEquals(new SerderKERI({ raw: stored[0]! }).route, "/ipex/grant");
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("ForwardHandler stores forwarded ACDC support payloads", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `forward-acdc-support-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    let mailboxer: Mailboxer | undefined;
    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const provider = hby.makeHab("provider", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      mailboxer = yield* openMailboxerForHabery(hby);
      const director = new MailboxDirector(hby, { mailboxer });
      const handler = new ForwardHandler(director, null, null);
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        mailboxer,
      });
      try {
        yield* settleRuntimeIngress(runtime, [recipient.makeEndRole(provider.pre, EndpointRoles.mailbox, true)]);

        const [serder, rawAttachments] = exchangeMessage("/fwd", {}, {
          sender: sender.pre,
          modifiers: {
            pre: recipient.pre,
            topic: CREDENTIAL_MAILBOX_TOPIC,
          },
          embeds: { evt: ACDC_FIXTURE_RAW },
        });
        const attachments = [{
          raw: rawAttachments,
          text: new TextDecoder().decode(rawAttachments),
        }];

        assertEquals(handler.verify({ serder, attachments }), true);
        // Endpoint provenance travels with this dispatch, across any async suspension.
        handler.handle({ serder, attachments, mailboxAid: provider.pre });

        const stored = mailboxer!.getTopicMsgs(
          mailboxTopicKey(recipient.pre, CREDENTIAL_MAILBOX_TOPIC),
        );
        assertEquals(stored.length, 1);
        assertEquals(stored[0], ACDC_FIXTURE_RAW);
      } finally {
        yield* runtime.close();
      }
    } finally {
      if (mailboxer?.opened) {
        yield* mailboxer.close();
      }
      yield* hby.close(true);
    }
  });
});

/** Proves EXN delivery falls back to a hosted witness mailbox when no direct or mailbox endpoints exist. */
Deno.test("Queued exchanges falls back to local witness mailbox storage", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `poster-local-witness-exn-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const witness = hby.makeHab("witness", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        wits: [witness.pre],
        toad: 1,
      });

      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      try {
        yield* settleRuntimeIngress(runtime, [witness.makeLocScheme("http://127.0.0.1:9124", witness.pre, "http")]);

        const postman = new Poster(hby, runtime.mailboxer, null, runtime.http, runtime.clock, null);
        const { serder, deliveries } = yield* deliverExchange(postman, sender, {
          recipient: recipient.pre,
          route: DELEGATE_REQUEST_ROUTE,
          payload: { delpre: recipient.pre },
        });

        assertEquals(deliveries, [`local-mailbox:${witness.pre}`]);
        assertEquals(serder.route, DELEGATE_REQUEST_ROUTE);
        const stored = runtime.mailboxer?.getTopicMsgs(
          mailboxTopicKey(recipient.pre, DELEGATE_MAILBOX_TOPIC),
        ) ?? [];
        assertEquals(stored.length, 1);
        assertEquals(
          new SerderKERI({ raw: stored[0]! }).route,
          DELEGATE_REQUEST_ROUTE,
        );
        const mailboxer = runtime.mailboxer!;
        const publish = mailboxer.storeMsg;
        mailboxer.storeMsg = () => false;
        try {
          yield* call(() =>
            assertRejects(
              () =>
                run(() =>
                  deliverMessage(postman, sender, {
                    recipient: recipient.pre,
                    topic: DELEGATE_MAILBOX_TOPIC,
                    message: stored[0]!,
                  })
                ),
              Error,
              "publication did not complete",
            )
          );
        } finally {
          mailboxer.storeMsg = publish;
        }
        assertEquals(mailboxer.getTopicMsgs(mailboxTopicKey(recipient.pre, DELEGATE_MAILBOX_TOPIC)).length, 1);
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves raw CESR delivery falls back to one witness with KERIpy-style introduction plus `/fwd`. */
Deno.test("Queued CESR falls back to a remote witness with introduce plus forwarded delivery", async () => {
  const bodies: Uint8Array[] = [];
  const controller = new AbortController();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, signal: controller.signal, onListen() {} },
    async (request) => {
      bodies.push(await readCesrRequestBytes(request));
      return new Response(null, { status: 204 });
    },
  );
  const { port } = server.addr;

  try {
    await run(function*() {
      const hby = yield* createHabery({
        name: `poster-remote-witness-bytes-${crypto.randomUUID()}`,
        temp: true,
        skipConfig: true,
      });
      const remoteHby = yield* createHabery({
        name: `poster-remote-peer-${crypto.randomUUID()}`,
        temp: true,
        skipConfig: true,
      });

      try {
        const sender = hby.makeHab("sender", undefined, {
          transferable: true,
          icount: 1,
          isith: "1",
          ncount: 1,
          nsith: "1",
          toad: 0,
        });
        const remoteWitness = remoteHby.makeHab("remote-witness", undefined, {
          transferable: false,
          icount: 1,
          isith: "1",
          toad: 0,
        });
        const recipient = hby.makeHab("recipient", undefined, {
          transferable: true,
          icount: 1,
          isith: "1",
          ncount: 1,
          nsith: "1",
          wits: [remoteWitness.pre],
          toad: 1,
        });

        const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock);
        try {
          for (const msg of remoteHby.db.clonePreIter(remoteWitness.pre)) {
            yield* settleRuntimeIngress(runtime, [msg]);
          }
          yield* settleRuntimeIngress(runtime, [remoteWitness.makeLocScheme(
            `http://127.0.0.1:${port}`,
            remoteWitness.pre,
            "http",
          )]);

          const message = sender.query(
            recipient.pre,
            sender.pre,
            { route: "logs", q: { s: "0" } },
          );
          const expectedIntro = introduce(sender, remoteWitness.pre);
          const introduction = yield* call(() => parseBytes(expectedIntro));
          const frameCount = introduction.length;

          const postman = new Poster(hby, null, runtime.protocol, runtime.http, runtime.clock, null);
          const result = yield* deliverMessage(postman, sender, {
            recipient: recipient.pre,
            message,
            topic: "/receipt",
          });

          assertEquals(result.deliveries, [`http://127.0.0.1:${port}`]);
          // Remove only the declared HTTP selector before comparing original signed wire.
          assertEquals(bodies.length, frameCount + 1);
          const originalIntro = [];
          for (const [index, frame] of introduction.entries()) {
            assertExists(frame.gvrsn);
            const selector = Counter.makeGVC(frame.gvrsn);
            assertEquals(bodies[index].subarray(0, selector.length), selector);
            originalIntro.push(bodies[index].subarray(selector.length));
          }
          assertEquals(concatBytes(...originalIntro), expectedIntro);

          const frames = parseBytes(bodies.at(-1)!);
          assertEquals(frames.length, 1);
          const delivered = frames[0].body;
          assert(delivered instanceof SerderKERI);
          assertEquals(delivered.route, "/fwd");
          assertEquals(delivered.ked?.q, {
            pre: recipient.pre,
            topic: "receipt",
          });
          // The v2 sender's query travels as the one nested child of a v2 /fwd exchange.
          const nested = frames[0].nests?.[0]?.body;
          assert(nested instanceof SerderKERI);
          assertEquals(nested.route, "logs");
          assertEquals(nested.ked?.q, { s: "0", i: recipient.pre, src: sender.pre });
          const receiptKey = dgKey(sender.pre, sender.kever!.said);
          const receipt = remoteWitness.receipt(sender.kever!.serder);
          let connections = 0;
          const tcpBodies: Uint8Array[][] = [];
          const transmitReceived = Promise.withResolvers<void>();
          const tcp = createServer({ allowHalfOpen: true }, (socket) => {
            const connection = ++connections;
            const chunks: Uint8Array[] = [];
            tcpBodies.push(chunks);
            socket.on("error", () => {});
            socket.on("data", (chunk) => chunks.push(new Uint8Array(chunk)));
            // The third sender is transmit-only and closes without reading. A reply to it can
            // reset the connection, and then this side never sees `end`.
            const transmitOnly = connection === 3;
            // A real signed receipt travels independently of the prepared upload's framing.
            if (!transmitOnly) socket.write(receipt);
            socket.once("end", () => {
              socket.end();
              if (transmitOnly) transmitReceived.resolve();
            });
          });
          yield* call(() => new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve)));
          try {
            const addr = tcp.address();
            if (!addr || typeof addr === "string") throw new Error("Expected TCP endpoint");
            const url = `tcp://127.0.0.1:${addr.port}`;
            hby.db.locs.pin([remoteWitness.pre, "tcp"], { url });
            const preferred = yield* deliverMessage(postman, sender, {
              recipient: recipient.pre,
              message,
              topic: "/receipt",
            });
            assertEquals(
              preferred.deliveries,
              [`http://127.0.0.1:${port}`],
              "HTTP remains preferred when TCP is also advertised",
            );
            hby.db.locs.rem([remoteWitness.pre, "http"]);
            const sent = yield* deliverMessage(postman, sender, {
              recipient: recipient.pre,
              message,
              topic: "/receipt",
            }, runtime.reactor);
            assertEquals(sent.deliveries, [url]);
            assertEquals(hby.db.rcts.get(receiptKey).length, 1, "explicit receiver persists the same-socket receipt");
            assertEquals(concatBytes(...tcpBodies[0]).subarray(0, expectedIntro.length), expectedIntro);
            const uploaded = yield* call(() => parseBytes(concatBytes(...tcpBodies[0])));
            const forwarded = uploaded.at(-1)!.body;
            if (!(forwarded instanceof SerderKERI)) throw new Error("Expected signed forwarded EXN");
            assertEquals(forwarded.route, "/fwd");
            assertEquals(forwarded.ked?.q, delivered.ked?.q);
            assertEquals(forwarded.ked?.e, delivered.ked?.e);
            hby.db.rcts.rem(receiptKey);
            runtime.respondant.owe({ kin: "replay", msgs: [message], src: sender.pre, dest: recipient.pre });
            runtime.respondant.respondOnce(sender);

            for (let pass = 0; pass < 4 && runtime.postman.hasPending; pass++) yield* runtime.postman.process();
            assertEquals(runtime.postman.hasPending, false);
            assertEquals(hby.db.rcts.get(receiptKey).length, 1, "actual queue caller lends its receiver");
            assertEquals(concatBytes(...tcpBodies[1]).subarray(0, expectedIntro.length), expectedIntro);

            hby.db.rcts.rem(receiptKey);
            yield* new TCPMessenger(url, runtime.clock).send(message);
            assertEquals(hby.db.rcts.get(receiptKey).length, 0, "standalone target is intentionally transmit-only");
            // Local transmission may complete before the remote application accepts the socket.
            yield* call(() => transmitReceived.promise);
            assertEquals(concatBytes(...tcpBodies[2]), message);
          } finally {
            yield* call(() =>
              new Promise<void>((resolve, reject) => tcp.close((error) => error ? reject(error) : resolve()))
            );
          }
        } finally {
          yield* runtime.close();
        }
      } finally {
        yield* remoteHby.close(true);
        yield* hby.close(true);
      }
    });
  } finally {
    controller.abort();
    try {
      await server.finished;
    } catch {
      // Abort-driven shutdown is expected here.
    }
  }
});

/** Proves KERIpy-style introduction carries all sender end-role replies. */
Deno.test("introduce includes mailbox and witness end-role replies when both are known", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `introduce-end-roles-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        wits: [],
        toad: 0,
      });
      const mailbox = hby.makeHab("mailbox", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const witness = hby.makeHab("witness", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const remote = hby.makeHab("remote", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });

      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock);
      try {
        yield* settleRuntimeIngress(runtime, [
          sender.makeEndRole(mailbox.pre, EndpointRoles.mailbox, true),
          sender.makeEndRole(witness.pre, EndpointRoles.witness, true),
        ]);

        const expected = concatBytes(
          ...hby.db.clonePreIter(sender.pre),
          ...hby.db.cloneDelegation(sender.kever!),
          sender.replyEndRole(sender.pre),
        );
        assertEquals(introduce(sender, remote.pre), expected);
        assertEquals(concatBytes(...introductionMessages(sender, remote.pre)), expected);
        const collect = sender.replyEndRole;
        sender.replyEndRole = () => {
          throw new Error("finite endpoint collector must not run");
        };
        try {
          assertEquals(introduce(sender, remote.pre), expected);
        } finally {
          sender.replyEndRole = collect;
        }
        const intro = (yield* call(() => parseBytes(introduce(sender, remote.pre))))
          .map(({ body }) => body as SerderKERI)
          .filter((serder) => serder.ilk === "rpy")
          .map((serder) => ({
            route: serder.route,
            role: (serder.ked?.a as Record<string, unknown> | undefined)?.role,
            eid: (serder.ked?.a as Record<string, unknown> | undefined)?.eid,
          }));

        assertEquals(
          intro.some((entry) =>
            entry.route === "/end/role/add"
            && entry.role === EndpointRoles.mailbox
            && entry.eid === mailbox.pre
          ),
          true,
        );
        assertEquals(
          intro.some((entry) =>
            entry.route === "/end/role/add"
            && entry.role === EndpointRoles.witness
            && entry.eid === witness.pre
          ),
          true,
        );
        yield* settleRuntimeIngress(runtime, [remote.receipt(sender.kever!.serder)]);
        const capture = hby.db.replay;
        hby.db.replay = () => {
          throw new Error("suppressed introduction must not capture");
        };
        try {
          assertEquals(introduce(sender, remote.pre).length, 0);
        } finally {
          hby.db.replay = capture;
        }
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Proves inbound `/fwd` storage accepts mailbox-like hosts but not controller-only hosts. */
Deno.test("ForwardHandler accepts mailbox, witness, and agent hosts but rejects controller-only hosts", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `forward-handler-host-types-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const mailboxHost = hby.makeHab("mailbox-host", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const agentHost = hby.makeHab("agent-host", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const controllerHost = hby.makeHab("controller-host", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const witnessHost = hby.makeHab("witness-host", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        wits: [witnessHost.pre],
        toad: 1,
      });

      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      try {
        yield* settleRuntimeIngress(runtime, [
          recipient.makeEndRole(mailboxHost.pre, EndpointRoles.mailbox, true),
          recipient.makeEndRole(agentHost.pre, EndpointRoles.agent, true),
          recipient.makeEndRole(
            controllerHost.pre,
            EndpointRoles.controller,
            true,
          ),
        ]);

        const forwarded = sender.query(
          recipient.pre,
          sender.pre,
          { route: "logs", q: { s: "0" } },
        );
        const wrapped = makeEmbeddedExchangeMessage("/fwd", {}, {
          sender: sender.pre,
          modifiers: { pre: recipient.pre, topic: "/receipt" },
          embeds: { evt: forwarded },
        });
        const handler = new ForwardHandler(runtime.mailboxDirector, null, null);
        const attachments = [{
          raw: wrapped.attachments,
          text: new TextDecoder().decode(wrapped.attachments),
        }];
        const countStored = () =>
          runtime.mailboxer?.getTopicMsgs(
            mailboxTopicKey(recipient.pre, "/receipt"),
          ).length ?? 0;

        handler.handle({ serder: wrapped.serder, attachments, mailboxAid: mailboxHost.pre });
        assertEquals(countStored(), 1);

        handler.handle({ serder: wrapped.serder, attachments, mailboxAid: agentHost.pre });
        assertEquals(countStored(), 2);

        handler.handle({ serder: wrapped.serder, attachments, mailboxAid: witnessHost.pre });
        assertEquals(countStored(), 3);

        handler.handle({ serder: wrapped.serder, attachments, mailboxAid: controllerHost.pre });
        assertEquals(countStored(), 3);
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

/** Real HTTP targets report partial/total failures without claiming durable enqueue. */
Deno.test("Poster direct sends report partial failure and complete only after every target succeeds", async () => {
  let mode: "partial" | "failed" | "success" = "partial";
  const requests: string[] = [];
  const methods: string[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    await request.arrayBuffer();
    const path = new URL(request.url).pathname;
    requests.push(path);
    methods.push(request.method);
    return new Response(null, { status: mode === "success" || (mode === "partial" && path === "/good") ? 204 : 503 });
  });
  try {
    await run(function*() {
      const hby = yield* createHabery({ name: `send-result-${crypto.randomUUID()}`, temp: true, skipConfig: true });
      const peer = yield* createHabery({ name: `send-peer-${crypto.randomUUID()}`, temp: true, skipConfig: true });
      const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock);
      try {
        const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient");
        for (const name of ["good", "bad"]) {
          const mailbox = peer.makeHab(name, undefined, { transferable: false });
          yield* runtime.reactor.processBytes(concatBytes(...peer.db.clonePreIter(mailbox.pre)));
          yield* runtime.reactor.processBytes(
            mailbox.makeLocScheme(`http://127.0.0.1:${server.addr.port}/${name}`, mailbox.pre, "http"),
          );
          yield* runtime.reactor.processBytes(recipient.makeEndRole(mailbox.pre, EndpointRoles.controller, true));
        }
        const message = concatBytes(...hby.db.clonePreIter(sender.pre));
        for (const kind of ["raw", "exchange", "stream"]) {
          const sendSelected = function*(): Operation<{ deliveries: string[] }> {
            if (kind === "raw") {
              return yield* deliverMessage(runtime.postman, sender, {
                recipient: recipient.pre,
                message,
                topic: "/receipt",
              });
            }
            if (kind === "exchange") {
              return yield* deliverExchange(runtime.postman, sender, {
                recipient: recipient.pre,
                route: "/challenge/response",
                payload: {},
              });
            }
            const evt = runtime.postman.sendStream({
              src: sender.pre,
              dest: recipient.pre,
              topic: "/receipt",
              msgs: [message],
            }, new Deck());
            yield* runtime.postman.process();
            const outcome = yield* outcomeOf(runtime.postman, evt);
            if (outcome.kin === "failed") throw outcome.error;
            return outcome;
          };
          for (const outcome of ["partial", "failed"] as const) {
            mode = outcome;
            requests.length = 0;
            methods.length = 0;
            const msg = kind === "exchange"
              ? createExchangeMessage(sender, {
                dest: recipient.pre,
                route: "/challenge/response",
                payload: {},
              }).msg
              : message;
            const source = { src: sender.pre, dest: recipient.pre, topic: "/receipt" };
            const evt = kind === "stream"
              ? runtime.postman.sendStream({ ...source, msgs: [msg] }, new Deck())
              : runtime.postman.send({ ...source, msg }, new Deck());
            yield* runtime.postman.process();
            const result = yield* outcomeOf(runtime.postman, evt);
            assertEquals(result.kin, "failed");
            if (kind === "stream") assertEquals(methods, ["PUT", "PUT"]);
            else assertEquals(methods.every(method => method === "POST"), true);
            assertEquals([...new Set(requests)].sort(), ["/bad", "/good"]);
            assertEquals(result.deliveries.map((url) => new URL(url).pathname), outcome === "partial" ? ["/good"] : []);
          }
          mode = "success";
          requests.length = 0;
          const result = yield* sendSelected();
          assertEquals(result.deliveries.length, 2);
          assertEquals([...new Set(requests)].sort(), ["/bad", "/good"]);
        }
      } finally {
        yield* runtime.close();
        yield* peer.close(true);
        yield* hby.close(true);
      }
    });
  } finally {
    await server.shutdown();
  }
});

Deno.test("Poster prepares qualified legacy and v2 messages with their actual forwarding shape", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const recipient = hby.makeHab("recipient");
      const senders = {
        v1: hby.makeHab("sender-v1", undefined, { version: Vrsn_1_0 }),
        v2: hby.makeHab("sender-v2", undefined, { version: Vrsn_2_0 }),
      };
      const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      try {
        const provider = remote.makeHab("provider", undefined, { transferable: false });
        const forwardedFrames: ReturnType<typeof parseBytes> = [];
        const http = httpClient(async (url, init) => {
          const [frame] = parseBytes(await readCesrRequestBytes(new Request(url, init)));
          if (frame.body instanceof SerderKERI && frame.body.route === "/fwd") forwardedFrames.push(frame);
          return new Response(null, { status: 204 });
        });
        const postman = new Poster(hby, null, null, http, systemClock, null);
        hby.db.ends.pin([recipient.pre, EndpointRoles.mailbox, provider.pre], { allowed: true });
        hby.db.locs.pin([provider.pre, "https"], { url: "https://mailbox.test/" });
        // A v2 member nests every child after its v2 introduction; only a v1 member's v1 child keeps the embed.
        for (
          const [sender, version, nested] of [
            [senders.v1, Vrsn_1_0, false],
            [senders.v2, Vrsn_1_0, true],
            [senders.v2, Vrsn_2_0, true],
          ] as const
        ) {
          const [body] = exchangeMessage("/application/message", { value: "retained" }, {
            sender: sender.pre,
            pvrsn: version,
          });
          const [child] = parseBytes(sender.endorse(body, { pipelined: false, gvrsn: version }));
          const message = yield* call(() => collectPayload(framePayload(child)));
          forwardedFrames.length = 0;
          const evt = postman.send(
            { src: sender.pre, dest: recipient.pre, topic: "/credential", msg: message },
            new Deck(),
          );
          // Source signatures precede rotation; only the outer delivery is constructed later.
          sender.rotate();
          yield* postman.process();
          assertEquals((yield* outcomeOf(postman, evt)).kin, "sent");
          const forwarded = forwardedFrames.at(-1);
          if (!forwarded) throw new Error("Expected the queued forwarding POST");
          assertEquals((forwarded.body as SerderKERI).route, "/fwd");
          assertEquals(forwarded.body.ked!.q, { pre: recipient.pre, topic: "credential" });
          if (nested) {
            assertEquals(forwarded.body.pvrsn, Vrsn_2_0);
            assertEquals(forwarded.nests!.length, 1);
            assertEquals(forwarded.nests![0].body.raw, body.raw);
            assertEquals(forwarded.nests![0].attachments.map((a) => a.raw), child.attachments.map((a) => a.raw));
          } else {
            assertEquals((forwarded.body.ked!.e as { evt: unknown }).evt, body.ked);
          }
        }
      } finally {
        yield* remote.close(true);
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("ordinary Poster traverses direct roles before one random mailbox and does not add witness delivery", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender");
    const wit = hby.makeHab("wit", undefined, { transferable: false, ncount: 0 });
    const recipient = hby.makeHab("recipient", undefined, { wits: [wit.pre], toad: 1 });
    const roles = [EndpointRoles.controller, EndpointRoles.agent, EndpointRoles.mailbox];
    for (const role of roles) {
      for (let idx = 0; idx < 2; idx++) {
        const endpoint = hby.makeHab(`${role}-${idx}`);
        hby.db.ends.pin([recipient.pre, role, endpoint.pre], { allowed: true });
        hby.db.locs.pin([endpoint.pre, "http"], { url: "http://unpreferred.test/" });
        hby.db.locs.pin([endpoint.pre, "https"], { url: `https://${role}-${idx}.test/` });
      }
    }
    hby.db.locs.pin([wit.pre, "http"], { url: "http://witness.test/" });
    const attempts: { url: string; route: string | null }[] = [];
    const methods: string[] = [];
    const postman = new Poster(
      hby,
      null,
      null,
      httpClient(async (url, init) => {
        methods.push(init!.method!);
        for (const frame of parseBytes(await readCesrRequestBytes(new Request(url, init)))) {
          const serder = frame.body;
          if (serder instanceof SerderKERI && (serder.ilk === "qry" || serder.route === "/fwd")) {
            attempts.push({ url, route: serder.route });
          }
        }
        return new Response(null, { status: 204 });
      }),
      systemClock,
      null,
    );
    const random = Math.random;
    try {
      const msg = sender.query(sender.pre, sender.pre, { route: "logs", q: {} });
      const ends = sender.endsFor(recipient.pre);
      for (const fraction of [0, 0.999]) {
        attempts.length = 0;
        const evt = postman.send({ src: sender.pre, dest: recipient.pre, topic: "/replay", msg }, new Deck());
        Math.random = () => fraction;
        yield* postman.process();
        Math.random = random;
        const result = yield* outcomeOf(postman, evt);
        assertEquals(result.kin, "sent");
        const direct = [EndpointRoles.controller, EndpointRoles.agent].flatMap((role) =>
          Object.values(ends[role]).map((urls) => ({ url: urls.https, route: "logs" }))
        );
        const mailboxes = Object.values(ends[EndpointRoles.mailbox]);
        assertEquals(attempts, [...direct, { url: mailboxes[fraction === 0 ? 0 : 1].https, route: "/fwd" }]);
        assertEquals(result.deliveries, attempts.map(({ url }) => url));
      }
      attempts.length = 0;
      methods.length = 0;
      const stream = postman.sendStream(
        { src: sender.pre, dest: recipient.pre, topic: "/replay", msgs: [msg, msg] },
        new Deck(),
      );
      yield* postman.process();
      assertEquals((yield* outcomeOf(postman, stream)).kin, "sent");
      assertEquals(methods, ["PUT", "PUT"], "one PUT for each selected direct controller endpoint");
      assertEquals(
        attempts,
        Object.values(ends[EndpointRoles.controller]).flatMap((urls) => [
          { url: urls.https, route: "logs" },
          { url: urls.https, route: "logs" },
        ]),
        "stream delivery uses only the first present role and sends raw source frames",
      );
    } finally {
      Math.random = random;
      yield* postman.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("poster reports an unsignable forward as failed and delivers later events", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient"), mailbox = hby.makeHab("mailbox");
    hby.db.ends.pin([recipient.pre, EndpointRoles.mailbox, mailbox.pre], { allowed: true });
    hby.db.locs.pin([mailbox.pre, "http"], { url: "http://mailbox.test/" });
    // A keyless habitat opened without its signer: it cannot sign the forwarding wrapper.
    const signer = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
    const serder = incept([signer.verfer.qb64], { version: Vrsn_2_0, code: signer.verfer.code, nsith: "0", toad: 0 });
    const keyless = hby.makeSignedHab("keyless", undefined, {
      serder,
      sigers: [signer.sign(serder.raw, { index: 0 }) as Siger],
    });
    const bodies: string[] = [];
    const postman = new Poster(
      hby,
      null,
      null,
      httpClient(async (url, init) => {
        bodies.push(new TextDecoder().decode(await readCesrRequestBytes(new Request(url, init))));
        return new Response(null, { status: 204 });
      }),
      systemClock,
      null,
    );
    try {
      const msg = sender.query(sender.pre, sender.pre, { route: "logs", q: {} });
      const unsignable = postman.send({ src: keyless.pre, dest: recipient.pre, topic: "/replay", msg }, new Deck());
      const later = postman.send({ src: sender.pre, dest: recipient.pre, topic: "/replay", msg }, new Deck());
      for (let pass = 0; pass < 4 && postman.hasPending; pass++) yield* postman.process();
      const failed = yield* outcomeOf(postman, unsignable);
      assertEquals(failed.kin, "failed");
      assert(failed.kin === "failed" && String(failed.error).includes("cannot sign now"));
      assertEquals((yield* outcomeOf(postman, later)).kin, "sent");
      assert(bodies.length > 0, "the signable event was posted");
      assertEquals(
        bodies.filter((body) => body.includes(keyless.pre)),
        [],
        "nothing was posted for the unsignable one",
      );
    } finally {
      yield* postman.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a message the Poster cannot prepare fails that delivery and the next is sent", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient"), mailbox = hby.makeHab("mailbox");
    hby.db.ends.pin([recipient.pre, EndpointRoles.mailbox, mailbox.pre], { allowed: true });
    hby.db.locs.pin([mailbox.pre, "http"], { url: "http://mailbox.test/" });
    const bodies: string[] = [];
    const postman = new Poster(
      hby,
      null,
      null,
      httpClient(async (url, init) => {
        bodies.push(new TextDecoder().decode(await readCesrRequestBytes(new Request(url, init))));
        return new Response(null, { status: 204 });
      }),
      systemClock,
      null,
    );
    try {
      const msg = sender.query(sender.pre, sender.pre, { route: "logs", q: {} });
      const queue = (bytes: Uint8Array) =>
        postman.send({ src: sender.pre, dest: recipient.pre, topic: "/replay", msg: bytes }, new Deck());
      // Not CESR at all; a message followed by opaque bytes; two messages where a forward wraps exactly one.
      const unpreparable = [
        queue(new TextEncoder().encode("####")),
        queue(concatBytes(msg, new TextEncoder().encode("####"))),
        queue(concatBytes(msg, msg)),
      ];
      for (let pass = 0; pass < 4 && postman.hasPending; pass++) yield* postman.process();
      for (const evt of unpreparable) {
        const outcome = yield* outcomeOf(postman, evt);
        assertEquals(outcome.kin, "failed");
        assert(outcome.kin === "failed" && outcome.error instanceof UnsendableMessageError, String(outcome));
      }
      assertEquals(bodies, [], "nothing was posted for an event that could not be prepared");
      // The same pass continues: a preparable event queued behind them is sent.
      queue(concatBytes(msg, msg));
      const later = queue(msg);
      for (let pass = 0; pass < 4 && postman.hasPending; pass++) yield* postman.process();
      assertEquals((yield* outcomeOf(postman, later)).kin, "sent");
      assert(bodies.length > 0, "the preparable event was posted");
    } finally {
      yield* postman.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a recipient location the HTTP client refuses fails that delivery and the loop continues", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), refused = hby.makeHab("refused"), reachable = hby.makeHab("reachable");
    // Accepted `/loc/scheme` admits these; the HTTP client and the TCP messenger refuse them by construction.
    const controllers = [hby.makeHab("credentials"), hby.makeHab("portless")];
    hby.db.locs.pin([controllers[0].pre, "http"], { url: "http://user:secret@controller.test/" });
    hby.db.locs.pin([controllers[1].pre, "tcp"], { url: "tcp://controller.test" });
    for (const controller of controllers) {
      hby.db.ends.pin([refused.pre, EndpointRoles.controller, controller.pre], { allowed: true });
    }
    hby.db.ends.pin([reachable.pre, EndpointRoles.controller, reachable.pre], { allowed: true });
    hby.db.locs.pin([reachable.pre, "http"], { url: "http://reachable.test/" });
    const urls: string[] = [];
    const postman = new Poster(
      hby,
      null,
      null,
      httpClient((url) => {
        urls.push(url);
        return Promise.resolve(new Response(null, { status: 204 }));
      }),
      systemClock,
      null,
    );
    try {
      const msg = sender.query(sender.pre, sender.pre, { route: "logs", q: {} });
      const first = postman.send({ src: sender.pre, dest: refused.pre, topic: "", msg }, new Deck());
      const next = postman.send({ src: sender.pre, dest: reachable.pre, topic: "", msg }, new Deck());
      for (let pass = 0; pass < 4 && postman.hasPending; pass++) yield* postman.process();
      const failed = yield* outcomeOf(postman, first);
      assert(failed.kin === "failed" && failed.error instanceof AggregateError, String(failed));
      assertEquals(failed.deliveries, []);
      assertEquals((yield* outcomeOf(postman, next)).kin, "sent");
      assertEquals(urls, ["http://reachable.test/"]);
    } finally {
      yield* postman.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a local provider different from the sender stores without a URL even after another target has no location", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient"), provider = hby.makeHab("provider");
    hby.db.ends.pin([recipient.pre, EndpointRoles.controller, recipient.pre], { allowed: true });
    hby.db.ends.pin([recipient.pre, EndpointRoles.mailbox, provider.pre], { allowed: true });
    const runtime = yield* createAgentRuntime(
      hby,
      httpClient(() => {
        throw new Error("No network endpoint was selected");
      }),
      systemClock,
      { enableMailboxStore: true },
    );
    try {
      const msg = sender.query(sender.pre, sender.pre, { route: "logs", q: {} });
      const evt = runtime.postman.send({ src: sender.pre, dest: recipient.pre, topic: "/credential", msg }, new Deck());
      yield* runtime.postman.process();
      const result = yield* outcomeOf(runtime.postman, evt);
      assertEquals(result.kin, "failed");
      if (result.kin === "failed") assertEquals(result.error instanceof ValidationError, true);
      assertEquals(result.deliveries, [`local-mailbox:${provider.pre}`]);
      assertEquals(runtime.mailboxer!.getTopicMsgs(`${recipient.pre}/credential`), [msg]);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("Poster stores locally for a recipient whose agent is a local habitat", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const edgeHby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    // The hosted co-member sends to the edge member, whose agent is this Habery's own `agent`.
    const sender = hby.makeHab("co-member"), agent = hby.makeHab("agent"), edge = edgeHby.makeHab("edge");
    hby.db.locs.pin([agent.pre, "http"], { url: "http://agent.test/" });
    hby.db.ends.pin([edge.pre, EndpointRoles.agent, agent.pre], { allowed: true });
    const runtime = yield* createAgentRuntime(
      hby,
      httpClient(() => {
        throw new Error("The agent must not post to its own ingress");
      }),
      systemClock,
      { enableMailboxStore: true },
    );
    try {
      const msg = sender.query(sender.pre, sender.pre, { route: "logs", q: {} });
      const evt = runtime.postman.send({ src: sender.pre, dest: edge.pre, topic: "/multisig", msg }, new Deck());
      yield* runtime.postman.process();
      const result = yield* outcomeOf(runtime.postman, evt);
      assertEquals([result.kin, result.deliveries], ["sent", [`local-mailbox:${agent.pre}`]]);
      assertEquals(runtime.mailboxer!.getTopicMsgs(`${edge.pre}/multisig`), [msg]);
    } finally {
      yield* runtime.close();
      yield* edgeHby.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("queued streams keep all source messages ordered at one randomly selected relay", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient");
    const peers = ["one", "two"].map((name) => hby.makeHab(name));
    for (const peer of peers) {
      hby.db.ends.pin([recipient.pre, EndpointRoles.mailbox, peer.pre], { allowed: true });
      hby.db.locs.pin([peer.pre, "http"], { url: `http://${peer.name}.relay.test/` });
    }
    const received: { url: string; subject: unknown }[] = [];
    const requests: { method: string; destination: string | null }[] = [];
    const postman = new Poster(
      hby,
      null,
      null,
      httpClient(async (url, init) => {
        requests.push({ method: init!.method!, destination: new Headers(init!.headers).get("CESR-DESTINATION") });
        for (const frame of parseBytes(await readCesrRequestBytes(new Request(url, init)))) {
          const outer = frame.body;
          if (outer instanceof SerderKERI && outer.route === "/fwd") {
            const nested = frame.nests?.[0]?.body;
            assert(nested instanceof SerderKERI);
            received.push({ url, subject: (nested.ked?.q as Record<string, unknown>).s });
          }
        }
        return new Response(null, { status: 204 });
      }),
      systemClock,
      null,
    );
    const msgs = ["0", "1"].map((s) => sender.query(sender.pre, sender.pre, { route: "logs", q: { s } }));
    const original = concatBytes(...msgs);
    const random = Math.random;
    let choices = 0;
    try {
      const evt = postman.sendStream({ src: sender.pre, dest: recipient.pre, topic: "/replay", msgs }, new Deck());
      msgs[0].fill(0);
      Math.random = () => {
        choices++;
        return 0.999;
      };
      yield* postman.process();
      Math.random = random;
      const result = yield* outcomeOf(postman, evt);
      assertEquals(result.kin, "sent");
      assertEquals(evt.msg, original, "admission captures complete signed source bytes");
      assertEquals(choices, 1, "one relay is chosen for the entire batch");
      const [selectedProvider, selectedUrls] = Object.entries(sender.endsFor(recipient.pre)[EndpointRoles.mailbox])[1];
      assertEquals(requests, [{ method: "PUT", destination: selectedProvider }]);
      const selected = selectedUrls.http;
      assertEquals(received, ["0", "1"].map((subject) => ({ url: selected, subject })));
      assertEquals(result.deliveries, [selected]);
    } finally {
      Math.random = random;
      yield* postman.close();
      yield* hby.close(true);
    }
  });
});
