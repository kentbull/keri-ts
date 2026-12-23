import { createProtocolHandler } from "@keri-ts/hosting";
import { call, run } from "effection";
import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { runTufa } from "../../../../../tufa/test/test-helpers.ts";
import { telEventStatus } from "../../../../src/app/credentials/tel-completion.ts";
import { publishPendingTel } from "../../../../src/app/credentials/tel-publishing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { Receiptor } from "../../../../src/app/witness/receipting.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { Schemer } from "../../../../src/core/scheming.ts";
import { Credentialer, Regery } from "../../../../src/vdr/credentialing.ts";
import { runAgentRuntimeUntil } from "../../../support/converging.ts";

Deno.test("TEL publication resumes receipt and dissemination escrows across reopen before completion", async () => {
  await run(function*() {
    const issuerHby = yield* createHabery({ name: `tel-issuer-${crypto.randomUUID()}`, temp: true, skipConfig: true });
    const witnessHby = yield* createHabery({
      name: `tel-witness-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const witness = witnessHby.makeHab("witness", undefined, { transferable: false });
    const issuer = issuerHby.makeHab("issuer", undefined, { wits: [witness.pre], toad: 1 });
    const http = new FetchHttpClient();
    const source = yield* createAgentRuntime(issuerHby, http, systemClock);
    const observer = yield* createAgentRuntime(witnessHby, http, systemClock);
    const handler = createProtocolHandler(observer, {
      hostedPrefixes: [witness.pre],
      serviceHab: witness,
      witnessHab: witness,
    });
    let refuseReceipts = false;
    let refuseTel = false;
    let telAttempts = 0;
    const telGenera = new Set<string | null>();
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
      if (new URL(request.url).pathname === "/receipts") {
        if (refuseReceipts) return new Response("withheld receipt", { status: 403 });
      } else if (request.method === "POST") {
        telAttempts++;
        telGenera.add(request.headers.get("CESR-Genus"));
        if (refuseTel) return new Response("publication unavailable", { status: 503 });
      }
      return await handler(request);
    });
    try {
      const url = `http://127.0.0.1:${server.addr.port}/`;
      for (const message of witnessHby.db.clonePreIter(witness.pre)) yield* source.reactor.processBytes(message);
      yield* source.reactor.processBytes(witness.makeLocScheme(url, witness.pre, Schemes.http));
      yield* source.reactor.processBytes(witness.makeEndRole(witness.pre, Roles.controller, true));
      const receiptor = new Receiptor(issuerHby, source.protocol, http, systemClock);
      yield* receiptor.receipt(issuer.pre, { sn: 0 });
      const rgy = source.vdr!;
      const registry = rgy.makeRegistry("registry", issuer);
      const regk = registry.regk!;
      const anchorSaid = issuer.kever!.said;
      const { reger, publication } = rgy;
      assertEquals(registry.complete(regk), false);
      assertEquals(publication.pendingReceipts().length, 1);
      assertEquals(telEventStatus(rgy, regk, 0), { state: "active", phase: "awaitingReceipts" });
      assertEquals(observer.vdr!.tvy.tevers.has(regk), false);

      refuseReceipts = true;
      // A witness that withholds its receipt ends only that target; the escrow stays for the next pass.
      yield* publishPendingTel(issuerHby, publication, receiptor, http, systemClock);
      assertEquals(publication.complete(regk), false);
      assertEquals(publication.pendingReceipts().length, 1);
      assertEquals(telAttempts, 0);
      yield* reger.close();
      yield* reger.reopen();
      const resumed = new Regery(issuerHby, { reger });
      assertEquals(resumed.publication.pendingReceipts().length, 1);

      refuseReceipts = false;
      refuseTel = true;
      // A witness that refuses the TEL publication ends only that target; the publication retries.
      yield* publishPendingTel(issuerHby, resumed.publication, receiptor, http, systemClock);
      assertEquals(resumed.publication.complete(regk), false);
      assertEquals(resumed.publication.pendingReceipts().length, 0);
      assertEquals(resumed.publication.pendingPublications().length, 1);
      assertEquals(telEventStatus(resumed, regk, 0), { state: "active", phase: "awaitingPublication" });
      assertEquals(observer.vdr!.tvy.tevers.has(regk), false);
      assertEquals(telAttempts > 0, true);
      yield* reger.close();
      yield* reger.reopen();

      // A witness that is unreachable ends only that target as well; its publication stays pending.
      const located = issuerHby.db.locs.get([witness.pre, Schemes.http])!;
      const closed = Deno.listen({ hostname: "127.0.0.1", port: 0 });
      const closedPort = (closed.addr as Deno.NetAddr).port;
      closed.close();
      issuerHby.db.locs.pin([witness.pre, Schemes.http], { ...located, url: `http://127.0.0.1:${closedPort}` });
      const unreachable = new Regery(issuerHby, { reger });
      yield* publishPendingTel(issuerHby, unreachable.publication, receiptor, http, systemClock);
      assertEquals(unreachable.publication.pendingPublications().length, 1);
      issuerHby.db.locs.pin([witness.pre, Schemes.http], located);

      refuseTel = false;
      const recovered = new Regery(issuerHby, { reger });
      yield* publishPendingTel(issuerHby, recovered.publication, receiptor, http, systemClock);
      assertEquals(recovered.publication.complete(regk), true);
      assertEquals(telEventStatus(recovered, regk, 0), { state: "complete" });
      assertEquals(telEventStatus(recovered, regk, 7), { state: "unknown", reason: "not-tracked" });
      assertEquals(recovered.publication.pendingPublications().length, 0);
      assertEquals(observer.vdr!.tvy.tevers.get(regk)?.serder.said, regk);
      assertEquals([...reger.ctel.getTopItemIter()][0][1].qb64, anchorSaid);
      yield* reger.close();
      yield* reger.reopen();
      const reopened = new Regery(issuerHby, { reger });
      const loaded = reopened.registryByName("registry")!;
      assertEquals(loaded.complete(regk), true);
      const schema = new Schemer({ sed: { $id: "", type: "object" } });
      issuerHby.db.schema.pin(schema.said, schema);
      const credentialer = new Credentialer(issuerHby, { reger, vry: reopened.vry });
      const creder = credentialer.create({ registry: loaded, schema: schema.said, recipient: issuer.pre });
      credentialer.issue(loaded, creder);
      assertEquals(loaded.complete(creder.said!), false);
      yield* runAgentRuntimeUntil(
        source,
        () => loaded.complete(creder.said!) && reger.saved.get(creder.said!) !== null,
        {
          hab: issuer,
          timeoutMs: 3000,
          pollMailbox: false,
        },
      );
      assertEquals(loaded.complete(creder.said!), true);
      assertEquals(observer.vdr!.tvy.tevers.get(regk)?.vcState(creder.said!)?.et, "iss");
      loaded.revoke(creder.said!);
      assertEquals(loaded.complete(creder.said!, 1), false);
      yield* publishPendingTel(issuerHby, reopened.publication, receiptor, http, systemClock);
      assertEquals(loaded.complete(creder.said!, 1), true);
      assertEquals(observer.vdr!.tvy.tevers.get(regk)?.vcState(creder.said!)?.et, "rev");
      // v1 TEL bodies from a v2 issuer travel with the issuer's v2 attachment genus.
      assertEquals(issuer.kelVersion.major, 2);
      assertEquals([...telGenera], ["2"]);
    } finally {
      yield* call(() => server.shutdown());
      handler.close?.();
      yield* source.close();
      yield* observer.close();
      yield* issuerHby.close(true);
      yield* witnessHby.close(true);
    }
  });
});

Deno.test("credential CLI waits for witnessed establishment-only registry and issuance after reopen", async () => {
  const root = await Deno.makeTempDir({ prefix: "credential-cli-publication-" });
  try {
    await run(function*() {
      const store = { name: "issuer", headDirPath: root, skipConfig: true };
      const hby = yield* createHabery(store);
      const witnessHby = yield* createHabery({
        name: `cli-witness-${crypto.randomUUID()}`,
        temp: true,
        skipConfig: true,
      });
      const witness = witnessHby.makeHab("witness", undefined, { transferable: false });
      const issuer = hby.makeHab("issuer", undefined, { wits: [witness.pre], toad: 1 });
      hby.makeHab("other");
      const http = new FetchHttpClient();
      const source = yield* createAgentRuntime(hby, http, systemClock);
      const observer = yield* createAgentRuntime(witnessHby, http, systemClock);
      const handler = createProtocolHandler(observer, {
        hostedPrefixes: [witness.pre],
        serviceHab: witness,
        witnessHab: witness,
      });
      const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);
      try {
        const url = `http://127.0.0.1:${server.addr.port}/`;
        for (const message of witnessHby.db.clonePreIter(witness.pre)) yield* source.reactor.processBytes(message);
        yield* source.reactor.processBytes(witness.makeLocScheme(url, witness.pre, Schemes.http));
        yield* source.reactor.processBytes(witness.makeEndRole(witness.pre, Roles.controller, true));
        yield* new Receiptor(hby, source.protocol, http, systemClock).receipt(issuer.pre, { sn: 0 });
        const schema = new Schemer({ sed: { $id: "", type: "object" } });
        hby.db.schema.pin(schema.said, schema);
        yield* source.close();
        yield* hby.close();

        const location = ["--name", store.name, "--head-dir", store.headDirPath, "--alias", "issuer"];
        const inception = yield* call(() =>
          runTufa([
            "vc",
            "registry",
            "incept",
            ...location,
            "--registry-name",
            "registry",
            "--est-only",
            "--timeout",
            "8",
          ])
        );
        assertEquals(inception.code, 0, inception.stdout + inception.stderr);
        const registry = JSON.parse(inception.stdout.trim().split(/\r?\n/).at(-1)!);
        assertEquals(registry.publicationComplete, true);
        assertEquals(observer.vdr!.tvy.tevers.get(registry.registry)?.estOnly, true);
        assertEquals(witnessHby.db.getKever(issuer.pre)?.ilk, "rot");
        const repeated = yield* call(() =>
          runTufa([
            "vc",
            "registry",
            "incept",
            ...location,
            "--registry-name",
            "registry",
            "--timeout",
            "0",
          ])
        );
        assertEquals(repeated.code === 0, false);
        assertStringIncludes(repeated.stderr, "already");
        const wrongIssuer = yield* call(() =>
          runTufa([
            "vc",
            "create",
            "--name",
            store.name,
            "--head-dir",
            root,
            "--alias",
            "other",
            "--registry-name",
            "registry",
            "--schema",
            schema.said,
            "--timeout",
            "0",
          ])
        );
        assertEquals(wrongIssuer.code === 0, false);
        assertStringIncludes(wrongIssuer.stderr, "does not control this registry");
        assertEquals(witnessHby.db.getKever(issuer.pre)?.sn, 1);
        const issuance = yield* call(() =>
          runTufa([
            "vc",
            "create",
            ...location,
            "--registry-name",
            "registry",
            "--schema",
            schema.said,
            "--recipient",
            witness.pre,
            "--data",
            "{\"role\":\"holder\"}",
            "--timeout",
            "8",
          ])
        );
        assertEquals(issuance.code, 0, issuance.stderr);
        const issued = JSON.parse(issuance.stdout.trim().split(/\r?\n/).at(-1)!);
        assertEquals(issued.status, "accept");
        assertEquals(issued.publicationComplete, true);
        assertEquals(observer.vdr!.tvy.tevers.get(registry.registry)?.vcState(issued.said)?.et, "iss");
        assertEquals(witnessHby.db.getKever(issuer.pre)?.sn, 2);
        assertEquals(witnessHby.db.getKever(issuer.pre)?.ilk, "rot");
        // The same real CLI/store/witness fixture also owns v2 BUP authoring.
        const v2Registry = yield* call(() =>
          runTufa(["vc", "registry", "incept", ...location, "--registry-name", "v2", "--acdc-v2"])
        );
        assertEquals(v2Registry.code, 0, v2Registry.stdout + v2Registry.stderr);
        const rip = JSON.parse(v2Registry.stdout.trim().split(/\r?\n/).at(-1)!);
        assertEquals(rip.accepted, true);
        const v2Issue = yield* call(() =>
          runTufa([
            "vc",
            "create",
            ...location,
            "--registry-name",
            "v2",
            "--acdc-v2",
            "--public",
            "--data",
            "{\"role\":\"holder\"}",
          ])
        );
        assertEquals(v2Issue.code, 0, v2Issue.stdout + v2Issue.stderr);
        const issuedV2 = JSON.parse(v2Issue.stdout.trim().split(/\r?\n/).at(-1)!);
        const advance = yield* call(() =>
          runTufa([
            "vc",
            "update",
            ...location,
            "--registry-name",
            "v2",
            "--said",
            issuedV2.credential,
            "--state",
            "renewed",
            "--public",
          ])
        );
        assertEquals(advance.code, 0, advance.stdout + advance.stderr);
        const v2Revoke = [
          "vc",
          "revoke",
          ...location,
          "--registry-name",
          "v2",
          "--said",
          issuedV2.credential,
          "--acdc-v2",
          "--public",
        ];
        const revoked = yield* call(() => runTufa(v2Revoke));
        assertEquals(revoked.code, 0, revoked.stdout + revoked.stderr);
        const revokedV2 = JSON.parse(revoked.stdout.trim().split(/\r?\n/).at(-1)!);
        const repeatedRevoke = yield* call(() => runTufa(v2Revoke));
        assertEquals(repeatedRevoke.code, 0, repeatedRevoke.stdout + repeatedRevoke.stderr);
        assertEquals(JSON.parse(repeatedRevoke.stdout.trim().split(/\r?\n/).at(-1)!).update, revokedV2.update);
        const reopened = yield* createHabery(store);
        const v2Runtime = yield* createAgentRuntime(reopened, http, systemClock);
        try {
          const exact = v2Runtime.acdc!.store.seqEvent(rip.registry, 3)!;
          assertEquals(exact.said, revokedV2.update);
          assertEquals(v2Runtime.acdc!.store.publicOpening(exact.said!)!.ts.label, "revoked");
          const anchor = v2Runtime.acdc!.store.anchor(exact.said!)!;
          assertEquals(reopened.db.fullyWitnessed(reopened.db.getEvtSerder(issuer.pre, anchor[1].qb64)!), true);
        } finally {
          yield* v2Runtime.close();
          yield* reopened.close();
        }
      } finally {
        yield* call(() => server.shutdown());
        handler.close?.();
        yield* source.close();
        yield* observer.close();
        yield* hby.close();
        yield* witnessHby.close(true);
      }
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
