/** Status-only consumers must still finish response cleanup before recording HTTP success. */
import { resource, run } from "effection";
import { assertEquals, assertRejects, assertStrictEquals } from "jsr:@std/assert";
import { FetchHttpClient, type HttpStreamResponse, systemClock, TransportError } from "keri-ts/runtime";
import { postWebhook, type VerifierWebhookBody } from "../src/webhook.ts";
import { httpClient } from "./fixtures.ts";

Deno.test("webhook HTTP success cannot hide response cleanup failure", async () => {
  const failure = new Error("webhook response cleanup fault");
  const http = new FetchHttpClient();
  http.open = () =>
    resource<HttpStreamResponse>(function*(provide) {
      try {
        yield* provide({ status: 202, ok: true, headers: new Headers(), async *body() {} });
      } finally {
        throw failure;
      }
    });
  const error = await assertRejects(() =>
    run(() =>
      postWebhook(http, systemClock, "http://unused.test/", {
        action: "iss",
        actor: "issuer",
        data: { schema: "schema" },
      })
    )
  );
  assertStrictEquals(error, failure);
  http.open = () =>
    resource<HttpStreamResponse>(function*() {
      throw new TransportError("webhook socket unavailable");
    });
  assertEquals(
    await run(() =>
      postWebhook(http, systemClock, "http://unused.test/", { action: "iss", actor: "issuer", data: {} })
    ),
    { kind: "failed", status: null, reason: "webhook socket unavailable" },
  );
});

Deno.test("a webhook attempt reports the HTTP status that refused it", async () => {
  const body: VerifierWebhookBody = { action: "rev", actor: "issuer", data: {} };
  const answered = (status: number) =>
    run(() => postWebhook(httpClient(() => new Response("", { status })), systemClock, "http://unused.test/", body));
  assertEquals(await answered(202), { kind: "delivered" });
  assertEquals(await answered(410), { kind: "failed", status: 410, reason: "HTTP 410" });
});
