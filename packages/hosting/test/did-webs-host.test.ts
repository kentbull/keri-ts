import { call, type Operation, run, spawn, type Task } from "effection";
import { assertEquals, assertExists } from "jsr:@std/assert";
import { createHabery } from "keri-ts/db/lmdb";
import { createAgentRuntime, FetchHttpClient, systemClock } from "keri-ts/runtime";
import { runDidWebsHost } from "../src/host/did-webs-host.ts";

interface ListeningHost {
  readonly task: Task<void>;
  readonly port: number;
}

/** Start a did:webs host on a free port and wait until it listens. */
function* listen(start: (onListen: (address: { port: number }) => void) => Operation<void>): Operation<ListeningHost> {
  const listening = Promise.withResolvers<number>();
  const task = yield* spawn(() => start(({ port }) => listening.resolve(port)));
  const port = yield* call(() => listening.promise);
  return { task, port };
}

function base64Url(raw: Uint8Array): string {
  return btoa(String.fromCharCode(...raw)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

Deno.test("did:webs host - a KERI 2.0 identifier resolves on a clean runtime with no legacy registry", async () => {
  await run(function*() {
    const hostHby = yield* createHabery({ name: `dws-host-${crypto.randomUUID()}`, temp: true, skipConfig: true });
    const resolverHby = yield* createHabery({
      name: `dws-resolver-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    // Neither runtime composes the legacy VDR registry.
    const hostRuntime = yield* createAgentRuntime(hostHby, new FetchHttpClient(), systemClock, { reger: null });
    const resolverRuntime = yield* createAgentRuntime(resolverHby, new FetchHttpClient(), systemClock, {
      reger: null,
    });
    try {
      assertEquals(hostRuntime.vdr, null);
      assertEquals(resolverRuntime.vdr, null);
      const hab = hostHby.makeHab("controller", undefined, { toad: 0 });
      assertEquals(hab.kever!.serder.pvrsn.major, 2);
      const verfer = hab.kever!.verfers[0]!;

      const host = yield* listen((onListen) =>
        runDidWebsHost(hostRuntime, {
          port: 0,
          hostedPrefixes: [hab.pre],
          didPath: "dws",
          insecureHttp: true,
          onListen,
        })
      );
      const resolver = yield* listen((onListen) =>
        runDidWebsHost(resolverRuntime, { port: 0, hostedPrefixes: [], insecureHttp: true, onListen })
      );
      try {
        const did = `did:webs:127.0.0.1%3A${host.port}:dws:${hab.pre}`;
        const keriCesr = yield* call(() => fetch(`http://127.0.0.1:${host.port}/dws/${hab.pre}/keri.cesr`));
        assertEquals(keriCesr.status, 200);
        assertEquals(keriCesr.headers.get("content-type"), "application/cesr");
        assertEquals((yield* call(() => keriCesr.bytes())).length > 0, true);

        const url = `http://127.0.0.1:${resolver.port}/1.0/identifiers/${encodeURIComponent(did)}`;
        const bare = yield* call(() => fetch(url));
        assertEquals(bare.status, 200);
        assertEquals(bare.headers.get("content-type"), "application/did+json");
        const envelope = yield* call(() => fetch(url, { headers: { Accept: "application/did-resolution+json" } }));
        assertEquals(envelope.status, 200);
        assertEquals(envelope.headers.get("content-type"), "application/did-resolution+json");
        const resolution = yield* call(() => envelope.json());
        assertEquals(resolution.didResolutionMetadata, { contentType: "application/did+json" });

        for (const document of [yield* call(() => bare.json()), resolution.didDocument]) {
          assertEquals(document.id, did);
          assertEquals(document.alsoKnownAs, undefined);
          assertEquals(document.verificationMethod, [{
            id: `#${verfer.qb64}`,
            type: "JsonWebKey",
            controller: did,
            publicKeyJwk: { kid: verfer.qb64, kty: "OKP", crv: "Ed25519", x: base64Url(verfer.raw) },
          }]);
        }
        // The resolver accepted the KEL from keri.cesr alone.
        assertExists(resolverHby.db.getKever(hab.pre));
      } finally {
        yield* resolver.task.halt();
        yield* host.task.halt();
      }
    } finally {
      yield* resolverRuntime.close();
      yield* hostRuntime.close();
      yield* resolverHby.close(true);
      yield* hostHby.close(true);
    }
  });
});

Deno.test("did:webs host - only the did:webs and resolver routes are served", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: `dws-routes-${crypto.randomUUID()}`, temp: true, skipConfig: true });
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, { reger: null });
    try {
      const hab = hby.makeHab("controller", undefined, { toad: 0 });
      const other = hby.makeHab("other", undefined, { toad: 0 });
      const host = yield* listen((onListen) =>
        runDidWebsHost(runtime, { port: 0, hostedPrefixes: [hab.pre], didPath: "dws", onListen })
      );
      try {
        const base = `http://127.0.0.1:${host.port}`;
        for (const path of [`/oobi/${hab.pre}/controller`, `/dws/${other.pre}/did.json`, "/health"]) {
          const response = yield* call(() => fetch(`${base}${path}`));
          assertEquals([path, response.status], [path, 404]);
          yield* call(() => response.body?.cancel());
        }
        const didJson = yield* call(() => fetch(`${base}/dws/${hab.pre}/did.json`));
        assertEquals(didJson.status, 200);
        assertEquals((yield* call(() => didJson.json())).id, `did:web:127.0.0.1%3A${host.port}:dws:${hab.pre}`);
      } finally {
        yield* host.task.halt();
      }
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});
