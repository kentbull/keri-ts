/** A host that only answers reads, such as the did:webs resolver, refuses messages it has no workers to answer. */
// @file-test-lane app-fast-parallel

import { call, run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { acceptedEventReplayMessage } from "keri-ts/runtime";
import { textOp } from "../../keri/test/effection-http.ts";
import { composeRuntime, temporaryHabery } from "../../keri/test/support/packet-runtime.ts";
import { owedBy, takeOwed, undelivered } from "../../keri/test/support/requests.ts";
import { createProtocolHandler } from "../src/http/protocol-handler.ts";

Deno.test("a read-only host refuses every message before it is processed", async () => {
  await run(function*() {
    const scene = yield* composeRuntime();
    const source = yield* temporaryHabery();
    const { hby, runtime } = scene;
    try {
      const host = hby.makeHab("host");
      takeOwed(runtime);
      const handler = createProtocolHandler(runtime, { serviceHab: host, readOnly: true });
      const peer = source.makeHab("peer");
      const event = acceptedEventReplayMessage(source, peer.pre, 0).message;
      for (const url of ["http://host.test/", "http://host.test/mailboxes", `http://host.test/${host.pre}/receipts`]) {
        const response = yield* call(() =>
          handler(
            new Request(url, {
              method: "POST",
              headers: { "Content-Type": "application/cesr" },
              body: event as Uint8Array<ArrayBuffer>,
            }),
          )
        );
        yield* textOp(response);
        assertEquals([response.status, response.headers.get("allow")], [405, "GET, HEAD"], url);
      }
      assertEquals([hby.db.getKever(peer.pre), undelivered(runtime).length, owedBy(runtime).length], [null, 0, 0]);
      const health = yield* call(() => handler(new Request("http://host.test/health")));
      yield* textOp(health);
      assertEquals(health.status, 200, "reads are still answered");
    } finally {
      yield* source.close(true);
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});
