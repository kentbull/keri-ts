/** What a CLI issuance leaves in the wallet when the command ends before the issuance is done. */
import { createProtocolHandler } from "@keri-ts/hosting";
import { RegistryCustody } from "@keri-ts/wallet";
import { call, ensure, type Operation, run, sleep, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { createHabery } from "keri-ts/db/lmdb";
import {
  type AgentRuntime,
  approveIssuanceExchange,
  type Hab,
  type Habery,
  RegistryAuthor,
  Roles,
  runAgentRuntime,
} from "keri-ts/runtime";
import { prepareDerivedIssuance, runDerivedIssuance } from "../src/cli/commands/ipex-issuance.ts";
import { type IssuanceHost, openIssuanceHost } from "../src/cli/support/wallet.ts";

interface Party extends IssuanceHost {
  hby: Habery;
  hab: Hab;
}

/** One party of an issuance over its own temporary stores. */
function* open(name: string): Operation<Party> {
  const hby = yield* createHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    bran: `${name}PasscodeSecretAB`,
  });
  yield* ensure(() => hby.close(true));
  const host = yield* openIssuanceHost(hby, { kram: { enabled: true } });
  return { ...host, hby, hab: hby.makeHab(name) };
}

/** Serve `party` on loopback and tell every party where; it answers 503 while `isDown`. */
function* serve(party: Party, parties: Party[], isDown: () => boolean): Operation<void> {
  const { hab, runtime } = party;
  const handler = createProtocolHandler(runtime, { hostedPrefixes: [hab.pre], serviceHab: hab });
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => isDown() ? new Response(null, { status: 503 }) : handler(request),
  );
  yield* ensure(() =>
    call(async () => {
      await server.shutdown();
      await handler.close?.();
    })
  );
  const endpoint = hab.makeLocScheme(`http://127.0.0.1:${server.addr.port}/`, hab.pre, "http");
  const controller = hab.makeEndRole(hab.pre, Roles.controller, true);
  for (const { runtime: { reactor } } of parties) {
    yield* reactor.processBytes(endpoint);
    yield* reactor.processBytes(controller);
  }
}

/** Consent to `grant` as soon as the holder has it. */
function* consent({ runtime }: Party, grant: string): Operation<void> {
  while (!runtime.exc.retainedInput(grant, { pending: true })) yield* sleep(10);
  approveIssuanceExchange(runtime.operations!.issuance, grant);
}

function isAnchored({ acdc }: AgentRuntime, registry: string): boolean {
  return acdc!.store.headEvent(registry)?.ilk === "bup";
}

Deno.test("a credential whose issuer command ended after the anchor can still be disclosed", async () => {
  await run(function*() {
    const issuer = yield* open("issuer"), holder = yield* open("holder"), parties = [issuer, holder];
    for (const from of parties) {
      for (const to of parties) {
        if (to === from) continue;
        for (const wire of from.hby.db.clonePreIter(from.hab.pre, 0)) yield* to.runtime.reactor.processBytes(wire);
      }
    }
    const { runtime, wallet, hab, hby } = issuer, rgy = runtime.acdc!;
    const author = new RegistryAuthor(rgy, { hby, *receipt() {} } as never);
    const registry = (yield* author.incept("credentials", hab.pre)).said!;
    const credential = author.create(author.registry("credentials", hab.pre), {
      issuee: holder.hab.pre,
      attribute: { name: "Ada" },
    });
    yield* serve(issuer, parties, () => false);
    // The holder is unreachable from the anchor on, so the issuance cannot finish delivering and be recorded.
    yield* serve(holder, parties, () => isAnchored(runtime, registry));
    const { grant } = yield* prepareDerivedIssuance(runtime, wallet, hab, credential, {
      recipient: holder.hab.pre,
      message: "Issue",
    });
    const agent = yield* spawn(() => runAgentRuntime(holder.runtime, { hab: holder.hab, pollMailbox: false }));
    const command = yield* spawn(() =>
      runDerivedIssuance(runtime, wallet, { hab, role: "issuer", grant }, { timeoutMs: 60_000 })
    );
    yield* consent(holder, grant);
    while (!isAnchored(runtime, registry)) yield* sleep(10);
    yield* command.halt();
    yield* agent.halt();
    assertEquals(wallet.inventory().issued, [], "the command ended before it recorded the issuance");
    // A disclosure in a later command reads the coordinates from the wallet.
    const later = new RegistryCustody({ hby, hab, registry: rgy.store, db: wallet.db });
    assertEquals(later.derivedOpening(rgy.store.headEvent(registry)!).td.nonce, credential.said);
  });
});
