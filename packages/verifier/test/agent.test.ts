import { concatBytes, Counter, Dater, type SerderACDC, type Versionage, Vrsn_1_0, Vrsn_2_0 } from "cesr-ts";
import { call, type Operation, resource, run, spawn } from "effection";
import { assertEquals, assertExists, assertStrictEquals } from "jsr:@std/assert";
import { type Reger } from "keri-ts/db";
import { createHabery } from "keri-ts/db/lmdb";
import { createReger } from "keri-ts/db/lmdb";
import {
  type AgentRuntime,
  createAgentRuntime,
  Credentialer,
  type Hab,
  type Habery,
  ipexCredentialGrant,
  ipexExnBody,
  Regery,
  type Registry,
  Schemer,
  Tevery,
  Verifier,
} from "keri-ts/runtime";
import {
  type AcdcV2Verification,
  type AcdcV2Verifier,
  createVerifierCueBaser,
  VerifierAgent,
  type VerifierAgentOptions,
  type VerifierBusinessValidator,
  type VerifierCueBaser,
} from "../mod.ts";
import { httpClient, manualClock } from "./fixtures.ts";

function schemaSed(): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    required: ["v", "d", "i", "ri", "s", "a"],
    properties: {
      v: { type: "string" },
      d: { type: "string" },
      i: { type: "string" },
      ri: { type: "string" },
      s: { type: "string" },
      a: {
        type: "object",
        required: ["i", "role"],
        properties: {
          i: { type: "string" },
          role: { type: "string" },
        },
      },
    },
  };
}

interface IssuedFixture {
  issuerHby: Habery;
  issuerReger: Reger;
  issuer: Hab;
  verifier: Hab;
  registry: Registry;
  creder: SerderACDC;
  grant: ReturnType<typeof ipexCredentialGrant>;
}

function issueFixture(
  issuerHby: Habery,
  issuerReger: Reger,
  verifierHby: Habery,
  gvrsn: Versionage = Vrsn_1_0,
): IssuedFixture {
  const issuer = issuerHby.makeHab("issuer", undefined, {
    transferable: true,
    icount: 1,
    isith: "1",
    ncount: 1,
    nsith: "1",
    toad: 0,
  });
  const verifier = verifierHby.makeHab("verifier", undefined, {
    transferable: true,
    icount: 1,
    isith: "1",
    ncount: 1,
    nsith: "1",
    toad: 0,
  });
  const schemer = new Schemer({ sed: schemaSed() });
  issuerHby.db.schema.pin(schemer.said, schemer);
  verifierHby.db.schema.pin(schemer.said, schemer);

  const issuerTvy = new Tevery({ db: issuerHby.db, reger: issuerReger });
  const issuerVry = new Verifier(issuerHby, { reger: issuerReger });
  const rgy = new Regery(issuerHby, { reger: issuerReger, tvy: issuerTvy, vry: issuerVry });
  const registry = rgy.makeRegistry("issuer-reg", issuer);
  const credentialer = new Credentialer(issuerHby, { reger: issuerReger, vry: issuerVry });
  const creder = credentialer.create({
    registry,
    schema: schemer.said,
    recipient: verifier.pre,
    data: { role: "verifier-subject" },
  });
  credentialer.issue(registry, creder);
  const grant = ipexCredentialGrant({
    hby: issuerHby,
    hab: issuer,
    reger: issuerReger,
    recipient: verifier.pre,
    credentialSaid: creder.said!,
    message: "grant",
    options: { gvrsn },
  });
  return { issuerHby, issuerReger, issuer, verifier, registry, creder, grant };
}

/** Admit supporting state before the grant, then settle escrows before each verifier assertion. */
function* ingestGrant(runtime: AgentRuntime, fixture: IssuedFixture): Operation<void> {
  for (const message of fixture.grant.support) {
    yield* runtime.reactor.processBytes(message);
  }
  yield* runtime.reactor.processBytes(
    concatBytes(Counter.makeGVC(fixture.grant.artifacts.acdc.genus), fixture.grant.wire),
  );
  yield* runtime.protocol.processEscrowsOnce();
}

/** Verify grant reconstruction reaches the webhook through the configured receiver genus. */
async function assertIssuanceWebhook(gvrsn: Versionage): Promise<void> {
  await run(function*() {
    const issuerHby = yield* createHabery({
      name: `verifier-agent-issuer-${crypto.randomUUID()}`,
      temp: true,
    });
    const issuerReger = yield* createReger({
      name: `verifier-agent-issuer-${crypto.randomUUID()}`,
      temp: true,
    });
    const verifierHby = yield* createHabery({
      name: `verifier-agent-holder-${crypto.randomUUID()}`,
      temp: true,
    });
    const verifierReger = yield* createReger({
      name: `verifier-agent-holder-${crypto.randomUUID()}`,
      temp: true,
    });
    const cdb = yield* createVerifierCueBaser({
      name: `verifier-agent-cdb-${crypto.randomUUID()}`,
      temp: true,
    });
    const requests: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
    const runtime = yield* createAgentRuntime(
      verifierHby,
      httpClient((_url, init) => {
        requests.push({
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          headers: new Headers(init?.headers),
        });
        return Promise.resolve(new Response("", { status: 202 }));
      }),
      fixedClock(),
      { reger: verifierReger },
    );
    try {
      const fixture = issueFixture(issuerHby, issuerReger, verifierHby, gvrsn);
      yield* ingestGrant(runtime, fixture);

      const agent = new VerifierAgent(
        verifierHby,
        verifierReger,
        cdb,
        runtime.protocol,
        runtime.http,
        runtime.clock,
        {},
        { hook: "http://example.test/hook", gvrsn },
      );
      if (gvrsn.major === 1) {
        const schema = fixture.creder.schema;
        if (typeof schema !== "string") throw new Error("Fixture requires a schema SAID");
        const refused = new VerifierAgent(
          verifierHby,
          verifierReger,
          cdb,
          runtime.protocol,
          runtime.http,
          runtime.clock,
          { [schema]: () => false },
          { hook: "http://example.test/hook", gvrsn },
        );
        const denied = yield* refused.processOnce();
        assertEquals(denied.webhooksSent, 0);
        assertEquals(denied.rejected, 1);
        assertEquals(requests.length, 0);
        assertEquals(verifierReger.saved.get(fixture.creder.said!)?.qb64, fixture.creder.said);
      }
      const result = yield* agent.processOnce();

      assertEquals(result.grantsQueued, 1);
      assertEquals(result.rejected, 0);
      assertEquals(result.presentationsReady, 1);
      assertEquals(result.webhooksSent, 1);
      assertEquals(requests.length, 1);
      assertEquals(requests[0]!.body.action, "iss");
      assertEquals(requests[0]!.body.actor, fixture.issuer.pre);
      assertEquals((requests[0]!.body.data as Record<string, unknown>).credential, fixture.creder.said);
      assertEquals((requests[0]!.body.data as Record<string, unknown>).recipient, fixture.verifier.pre);
      assertEquals(requests[0]!.headers.get("sally-resource"), fixture.creder.schema);
      assertExists(cdb.ack.get([fixture.creder.said!]));
      assertEquals(cdb.iss.get([fixture.creder.said!]), null);
    } finally {
      yield* runtime.close();
      yield* cdb.close(true);
      yield* verifierReger.close(true);
      yield* verifierHby.close(true);
      yield* issuerReger.close(true);
      yield* issuerHby.close(true);
    }
  });
}

for (const genus of [Vrsn_1_0, Vrsn_2_0]) {
  Deno.test(`VerifierAgent scans genus ${genus.major} grants and sends issuance webhook without notifier dependency`, () =>
    assertIssuanceWebhook(genus));
}

Deno.test("VerifierAgent sends a revocation webhook and tries a refused one again", async () => {
  await run(function*() {
    const issuerHby = yield* createHabery({
      name: `verifier-agent-rev-issuer-${crypto.randomUUID()}`,
      temp: true,
    });
    const issuerReger = yield* createReger({
      name: `verifier-agent-rev-issuer-${crypto.randomUUID()}`,
      temp: true,
    });
    const verifierHby = yield* createHabery({
      name: `verifier-agent-rev-holder-${crypto.randomUUID()}`,
      temp: true,
    });
    const verifierReger = yield* createReger({
      name: `verifier-agent-rev-holder-${crypto.randomUUID()}`,
      temp: true,
    });
    const cdb = yield* createVerifierCueBaser({
      name: `verifier-agent-rev-cdb-${crypto.randomUUID()}`,
      temp: true,
    });
    const requests: Array<Record<string, unknown>> = [];
    const clock = manualClock(Date.UTC(2034, 0, 1));
    let acceptRevocation = false;
    const runtime = yield* createAgentRuntime(
      verifierHby,
      httpClient((_url, init) => {
        requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve(
          new Response("", { status: requests.at(-1)!.action === "rev" && !acceptRevocation ? 503 : 200 }),
        );
      }),
      clock,
      { reger: verifierReger },
    );
    try {
      const fixture = issueFixture(issuerHby, issuerReger, verifierHby);
      yield* ingestGrant(runtime, fixture);
      const agent = new VerifierAgent(
        verifierHby,
        verifierReger,
        cdb,
        runtime.protocol,
        runtime.http,
        runtime.clock,
        {},
        { hook: "http://example.test/hook" },
      );
      yield* agent.processOnce();

      const revocation = fixture.registry.revoke(fixture.creder.said!);
      for (const message of issuerHby.db.clonePreIter(fixture.issuer.pre)) {
        yield* runtime.reactor.processBytes(message);
      }
      for (const message of issuerReger.clonePreIter(fixture.creder.said!)) {
        yield* runtime.reactor.processBytes(message);
      }
      yield* runtime.protocol.processEscrowsOnce();

      const pin = cdb.rev.pin;
      for (const failure of [new Error("revocation storage fault"), undefined]) {
        cdb.rev.pin = () => {
          throw failure;
        };
        let caught = false;
        try {
          yield* call(() => run(() => agent.processOnce()));
        } catch (error) {
          caught = true;
          assertStrictEquals(error, failure);
        } finally {
          cdb.rev.pin = pin;
        }
        assertEquals(caught, true, "storage failure must preserve its exact identity");
        assertEquals(cdb.rev.get([fixture.creder.said!]), null);
        assertEquals(requests.length, 1, "failed publication must not send a webhook");
      }
      const result = yield* agent.processOnce();
      assertReadyTime(cdb.revk, fixture.creder.said!, clock.now());
      assertEquals(result.webhooksFailed, 1);
      assertEquals(result.webhooksSent, 0);
      acceptRevocation = true;
      clock.advance(1_000);
      const delivered = yield* agent.processOnce();

      assertEquals(result.revocationsQueued, 1);
      assertEquals(result.revocationsReady, 1);
      assertEquals(delivered.webhooksSent, 1);
      assertEquals(requests.length, 3);
      assertEquals(requests[1]!.action, "rev");
      assertEquals((requests[1]!.data as Record<string, unknown>).credential, fixture.creder.said);
      assertEquals((requests[1]!.data as Record<string, unknown>).revocationTimestamp, revocation.serder.ked!.dt);
    } finally {
      yield* runtime.close();

      yield* cdb.close(true);
      yield* verifierReger.close(true);
      yield* verifierHby.close(true);
      yield* issuerReger.close(true);
      yield* issuerHby.close(true);
    }
  });
});

Deno.test("VerifierAgent sends one webhook for one revocation, however often it looks", async () => {
  await run(function*() {
    const issuerHby = yield* createHabery({
      name: `verifier-agent-persisted-rev-issuer-${crypto.randomUUID()}`,
      temp: true,
    });
    const issuerReger = yield* createReger({
      name: `verifier-agent-persisted-rev-issuer-${crypto.randomUUID()}`,
      temp: true,
    });
    const verifierHby = yield* createHabery({
      name: `verifier-agent-persisted-rev-holder-${crypto.randomUUID()}`,
      temp: true,
    });
    const verifierReger = yield* createReger({
      name: `verifier-agent-persisted-rev-holder-${crypto.randomUUID()}`,
      temp: true,
    });
    const cdb = yield* createVerifierCueBaser({
      name: `verifier-agent-persisted-rev-cdb-${crypto.randomUUID()}`,
      temp: true,
    });
    const requests: Array<Record<string, unknown>> = [];
    const clock = manualClock(Date.UTC(2034, 0, 1));
    let acceptRevocation = false;
    const runtime = yield* createAgentRuntime(
      verifierHby,
      httpClient((_url, init) => {
        requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve(
          new Response("", { status: requests.at(-1)!.action === "rev" && !acceptRevocation ? 503 : 200 }),
        );
      }),
      clock,
      { reger: verifierReger },
    );
    try {
      const fixture = issueFixture(issuerHby, issuerReger, verifierHby);
      yield* ingestGrant(runtime, fixture);
      const agent = new VerifierAgent(
        verifierHby,
        verifierReger,
        cdb,
        runtime.protocol,
        runtime.http,
        runtime.clock,
        {},
        { hook: "http://example.test/hook" },
      );
      yield* agent.processOnce();
      assertExists(cdb.ack.get([fixture.creder.said!]));

      const revocation = fixture.registry.revoke(fixture.creder.said!);
      for (const message of issuerHby.db.clonePreIter(fixture.issuer.pre)) {
        yield* runtime.reactor.processBytes(message);
      }
      for (const message of issuerReger.clonePreIter(fixture.creder.said!)) {
        yield* runtime.reactor.processBytes(message);
      }
      yield* runtime.protocol.processEscrowsOnce();

      const result = yield* agent.processOnce();
      assertReadyTime(cdb.revk, fixture.creder.said!, clock.now());
      assertEquals(result.webhooksFailed, 1);
      assertEquals(result.webhooksSent, 0);
      acceptRevocation = true;
      clock.advance(1_000);
      const delivered = yield* agent.processOnce();
      const repeat = yield* agent.processOnce();

      assertEquals(result.revocationsQueued, 1);
      assertEquals(result.revocationsReady, 1);
      assertEquals(delivered.webhooksSent, 1);
      assertEquals(repeat.revocationsQueued, 0);
      assertEquals(repeat.webhooksSent, 0);
      assertEquals(requests.length, 3);
      assertEquals(requests[1]!.action, "rev");
      assertEquals((requests[1]!.data as Record<string, unknown>).revocationTimestamp, revocation.serder.ked!.dt);
      assertExists(cdb.rack.get([fixture.creder.said!]));
    } finally {
      yield* runtime.close();
      yield* cdb.close(true);
      yield* verifierReger.close(true);
      yield* verifierHby.close(true);
      yield* issuerReger.close(true);
      yield* issuerHby.close(true);
    }
  });
});

/** Assert actual persisted workflow keys, rather than the implementation's private clock helper. */
function assertReadyTime(db: VerifierCueBaser["recv"], said: string, expected: number): void {
  const rows = [...db.getTopItemIter([said, ""])];
  assertEquals(rows.length, 1);
  const dater = new Dater({ qb64: rows[0]![0][1]! });
  assertEquals(Date.parse(dater.dts), expected);
}

Deno.test("VerifierAgent uses one wall clock for webhook admission, headers and retries, which do not expire", async () => {
  await run(function*() {
    const issuerHby = yield* createHabery({ name: "clock-issuer", temp: true });
    const issuerReger = yield* createReger({ name: "clock-issuer", temp: true });
    const verifierHby = yield* createHabery({ name: "clock-verifier", temp: true });
    const verifierReger = yield* createReger({ name: "clock-verifier", temp: true });
    const cdb = yield* createVerifierCueBaser({ name: "clock-cues", temp: true });
    // Deliberately differ from the real clock so accidental Date.now() calls cannot pass.
    const clock = manualClock(Date.UTC(2034, 0, 1));
    const requests: Array<{ headers: Headers; data: Record<string, unknown> }> = [];
    const http = httpClient((_url, init) => {
      requests.push({ headers: new Headers(init?.headers), data: JSON.parse(String(init?.body)).data });
      return Promise.resolve(new Response("refused", { status: 503 }));
    });
    const runtime = yield* createAgentRuntime(verifierHby, http, clock, {
      reger: verifierReger,
    });
    try {
      const fixture = issueFixture(issuerHby, issuerReger, verifierHby);
      yield* ingestGrant(runtime, fixture);
      const timeoutMs = 3_000, admittedAt = clock.now();
      const agent = new VerifierAgent(
        verifierHby,
        verifierReger,
        cdb,
        runtime.protocol,
        http,
        clock,
        {},
        { hook: "https://hook.test/", timeoutMs },
      );

      const result = yield* agent.processOnce();
      assertEquals([result.presentationsReady, result.webhooksFailed], [1, 1]);
      assertReadyTime(cdb.recv, fixture.creder.said!, admittedAt);
      assertEquals(requests[0]!.headers.get("sally-timestamp"), new Date(admittedAt).toISOString());
      const attrs = fixture.creder.attrib as Record<string, unknown>;
      assertExists(attrs.dt);
      assertEquals(requests[0]!.data.issueTimestamp, attrs.dt);

      // The first retry is due after a second. It samples current time without changing admission, and the row stays.
      clock.advance(1_000);
      yield* agent.processOnce();
      assertReadyTime(cdb.recv, fixture.creder.said!, admittedAt);
      assertEquals(requests[1]!.headers.get("sally-timestamp"), new Date(clock.now()).toISOString());

      // The next one is due two seconds later, which is also the age at which a row that lacks evidence expires.
      clock.advance(2_000);
      yield* agent.processOnce();
      assertEquals(requests.length, 3);
      assertEquals(requests[2]!.headers.get("sally-timestamp"), new Date(clock.now()).toISOString());
      assertReadyTime(cdb.recv, fixture.creder.said!, admittedAt);
      assertEquals(cdb.ack.get([fixture.creder.said!]), null);
    } finally {
      yield* runtime.close();
      yield* cdb.close(true);
      yield* verifierReger.close(true);
      yield* verifierHby.close(true);
      yield* issuerReger.close(true);
      yield* issuerHby.close(true);
    }
  });
});

/** A verifier agent at work on a clock that the test moves, with an issuer whose Grant it did not receive yet. */
interface RunningVerifier {
  readonly runtime: AgentRuntime;
  readonly agent: VerifierAgent;
  readonly cdb: VerifierCueBaser;
  readonly clock: ReturnType<typeof manualClock>;
  readonly fixture: IssuedFixture;
  /** Actions of the webhooks that were tried, with the seconds since the start. */
  readonly tries: Array<[action: string, second: number]>;
  /** What the webhook answers from now on. */
  readonly answer: { status: number };
  /** How many passes the agent has made. */
  passes(): number;
  /** Move the clock and let the agent finish what became due. */
  elapse(seconds: number): Operation<void>;
}

/** Compose a {@link RunningVerifier} in the caller's scope, which closes everything it opened. */
function runningVerifier(options: Partial<VerifierAgentOptions> = {}): Operation<RunningVerifier> {
  return resource(function*(provide) {
    // A temporary store has one directory per name, so two runs at a time need names of their own.
    const suffix = crypto.randomUUID();
    const issuerHby = yield* createHabery({ name: `running-issuer-${suffix}`, temp: true });
    const issuerReger = yield* createReger({ name: `running-issuer-${suffix}`, temp: true });
    const verifierHby = yield* createHabery({ name: `running-verifier-${suffix}`, temp: true });
    const reger = yield* createReger({ name: `running-verifier-${suffix}`, temp: true });
    const cdb = yield* createVerifierCueBaser({ name: `running-cues-${suffix}`, temp: true });
    const clock = manualClock(Date.now()), startedAt = clock.now();
    const tries: RunningVerifier["tries"] = [], answer = { status: 503 };
    const http = httpClient((_url, init) => {
      tries.push([JSON.parse(String(init.body)).action, (clock.now() - startedAt) / 1_000]);
      return Promise.resolve(new Response("", { status: answer.status }));
    });
    const runtime = yield* createAgentRuntime(verifierHby, http, clock, { reger });
    const agent = new VerifierAgent(verifierHby, reger, cdb, runtime.protocol, http, clock, {}, {
      hook: "https://hook.test/",
      ...options,
    });
    let passes = 0;
    try {
      yield* spawn(function*() {
        while (true) {
          yield* agent.nextPass();
          passes++;
        }
      });
      yield* settled();
      yield* provide({
        runtime,
        agent,
        cdb,
        clock,
        fixture: issueFixture(issuerHby, issuerReger, verifierHby),
        tries,
        answer,
        passes: () => passes,
        *elapse(seconds) {
          clock.advance(seconds * 1_000);
          yield* settled();
        },
      });
    } finally {
      yield* runtime.close();
      yield* cdb.close(true);
      yield* reger.close(true);
      yield* verifierHby.close(true);
      yield* issuerReger.close(true);
      yield* issuerHby.close(true);
    }
  });
}

/** Bring the fixture's Grant with all its evidence, and the packet the runtime sends for it. */
function* presented({ runtime, agent, fixture }: RunningVerifier): Operation<void> {
  yield* ingestGrant(runtime, fixture);
  agent.work.push({ kind: "exn", said: fixture.grant.grant.said! });
  yield* settled();
}

Deno.test("a running VerifierAgent tries a refused webhook until it is accepted, and wakes for nothing else", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier({ timeoutMs: 10_000 }), { tries, answer, passes, elapse, cdb } = verifier;
    assertEquals([passes(), tries.length], [1, 0], "it looks at what is stored once, and then sleeps");
    yield* presented(verifier);
    assertEquals(tries, [["iss", 0]], "a packet brings it back");

    const passesAfterGrant = passes();
    yield* elapse(0.999);
    assertEquals(passes(), passesAfterGrant, "no pass while nothing is due");
    yield* elapse(0.001);
    for (const wait of [2, 4, 8, 16, 32, 64, 128, 256]) yield* elapse(wait);
    // No packet came since the Grant, and the ten seconds a row may lack evidence do not end a delivery.
    assertEquals(tries.map(([, second]) => second), [0, 1, 3, 7, 15, 31, 63, 127, 255, 511]);

    answer.status = 200;
    yield* elapse(299);
    assertEquals(tries.length, 10, "the wait doubles up to five minutes");
    yield* elapse(1);
    assertEquals(tries.at(-1), ["iss", 811], "a delivery after a long outage still counts");
    assertEquals(cdb.deadLetters(), []);
    assertExists(cdb.ack.get([verifier.fixture.creder.said!]));
    assertEquals([cdb.recv.cntAll(), cdb.retries.cntAll()], [0, 0]);
    const passesAtEnd = passes();
    yield* elapse(24 * 60 * 60);
    assertEquals([passes(), tries.length], [passesAtEnd, 11], "nothing is left to wake for");
  });
});

Deno.test("a VerifierAgent that starts again keeps the time of the next try", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { runtime, cdb, clock, tries, elapse } = verifier;
    yield* presented(verifier);
    for (const wait of [1, 2]) yield* elapse(wait);
    assertEquals(tries.length, 3, "the next try is four seconds away");

    clock.advance(1_000);
    const restarted = new VerifierAgent(
      runtime.hby,
      verifier.agent.reger,
      cdb,
      runtime.protocol,
      runtime.http,
      clock,
      {},
      { hook: "https://hook.test/" },
    );
    assertEquals((yield* restarted.nextPass()).webhooksFailed, 0);
    assertEquals(tries.length, 3);
    yield* elapse(3);
    assertEquals(tries.length, 4);
  });
});

Deno.test("a VerifierAgent forgets a webhook when it no longer holds the Grant it reports", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { runtime, cdb, tries, elapse, fixture } = verifier;
    yield* presented(verifier);
    runtime.hby.db.exns.rem([fixture.grant.grant.said!]);
    yield* elapse(1);
    assertEquals([tries.length, cdb.recv.cntAll(), cdb.retries.cntAll()], [1, 0, 0]);
  });
});

Deno.test("a credential revoked before its presentation was delivered is reported as revoked and never as issued", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { runtime, tries, answer, elapse, fixture } = verifier;
    yield* presented(verifier);
    fixture.registry.revoke(fixture.creder.said!);
    const events = [
      ...fixture.issuerHby.db.clonePreIter(fixture.issuer.pre),
      ...fixture.issuerReger.clonePreIter(fixture.creder.said!),
    ];
    for (const message of events) yield* runtime.reactor.processBytes(message);
    yield* runtime.protocol.processEscrowsOnce();
    answer.status = 200;
    yield* elapse(1);
    yield* elapse(300);
    assertEquals(tries, [["iss", 0], ["rev", 1]]);
  });
});

/** Bring the fixture's Grant without the registry of its credential, and the packet the runtime sends for it. */
function* presentedWithoutRegistry({ runtime, agent, cdb, fixture }: RunningVerifier): Operation<void> {
  const { grant, wire, artifacts } = fixture.grant;
  // The issuer's KEL lets the Grant in.
  const kel = [...fixture.issuerHby.db.clonePreIter(fixture.issuer.pre)];
  for (const message of kel) yield* runtime.reactor.processBytes(message);
  yield* runtime.reactor.processBytes(concatBytes(Counter.makeGVC(artifacts.acdc.genus), wire));
  agent.work.push({ kind: "exn", said: grant.said! });
  yield* settled();
  assertEquals(cdb.retries.get(["evidence", grant.said!])?.failures, 1);
  agent.work.clear();
}

/** Bring the registry that {@link presentedWithoutRegistry} left out; no packet tells the agent. */
function* registryArrived({ runtime, fixture }: RunningVerifier): Operation<void> {
  for (const message of fixture.grant.support) yield* runtime.reactor.processBytes(message);
}

/** A time as the stored records write it. */
const isoAt = (ms: number) => new Date(ms).toISOString().replace("Z", "000+00:00");

Deno.test("evidence that arrives within the hour, up to its last moment, is taken in and its webhook delivered", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, answer, elapse } = verifier;
    answer.status = 200;
    yield* presentedWithoutRegistry(verifier);
    // The try at 3599 s would be followed after a longer wait; the end of the window is the earlier time.
    yield* elapse(3_599);
    yield* registryArrived(verifier);
    yield* elapse(0.999);
    assertEquals(tries, []);
    yield* elapse(0.001);
    assertEquals(tries, [["iss", 3_600]]);
    assertEquals([cdb.retries.cntAll(), cdb.evidenceFailures().length], [0, 0]);
  });
});

Deno.test("a Grant whose evidence does not arrive within the hour ends as failed, and a new Grant starts anew", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { agent, cdb, clock, tries, passes, answer, elapse, fixture } = verifier;
    const startedAt = clock.now(), first = fixture.grant.grant.said!, credential = fixture.creder.said!;
    answer.status = 200;
    yield* presentedWithoutRegistry(verifier);
    yield* elapse(3_599);
    assertEquals(cdb.evidenceFailures(), []);
    yield* elapse(1);
    const [failed] = cdb.evidenceFailures();
    assertEquals(failed!.asDict(), {
      grant: first,
      credential,
      reason: "missingRegistry",
      failures: 3,
      firstFailedAt: isoAt(startedAt),
      endedAt: isoAt(startedAt + 3_600_000),
    });
    assertEquals([cdb.getCounts().failedEvidence, cdb.iss.cntAll(), cdb.retries.cntAll()], [1, 0, 0]);

    // Neither time, late evidence, a packet nor a restart brings that Grant back.
    const passesAtEnd = passes();
    yield* elapse(24 * 60 * 60);
    assertEquals(passes(), passesAtEnd, "nothing is left to wake for");
    yield* registryArrived(verifier);
    agent.work.push({ kind: "exn", said: first });
    yield* settled();
    const result = yield* restarted(verifier).nextPass();
    assertEquals([result.grantsQueued, result.evidenceFailed, cdb.retries.cntAll(), tries.length], [0, 0, 0, 0]);

    yield* presentedAgain(verifier, "second time");
    assertEquals(tries.map(([action]) => action), ["iss"]);
    assertEquals(cdb.evidenceFailures(), [failed], "the failure stays on record");
  });
});

Deno.test("a configured evidence window outlasts the escrows, whose dropped evidence is taken in again", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier({ evidenceWindowMs: 48 * 60 * 60 * 1_000 });
    const { runtime, cdb, tries, answer, elapse } = verifier;
    answer.status = 200;
    yield* presentedWithoutRegistry(verifier);
    // The agent and the escrows sleep through a day; then the escrows drop what is an hour old.
    yield* elapse(24 * 60 * 60);
    yield* runtime.protocol.processEscrowsOnce();
    yield* registryArrived(verifier);
    yield* elapse(300);
    assertEquals([tries.length, cdb.retries.cntAll(), cdb.evidenceFailures().length], [1, 0, 0]);
  });
});

Deno.test("a credential whose only Grant ended as failed is not reported as revoked", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier({ evidenceWindowMs: 10_000 }), { agent, tries, elapse, fixture } = verifier;
    yield* presentedWithoutRegistry(verifier);
    yield* elapse(10);
    assertEquals(verifier.cdb.evidenceFailures().length, 1);
    yield* registryArrived(verifier);
    yield* verifier.runtime.protocol.processEscrowsOnce();
    assertExists(agent.reger.saved.get([fixture.creder.said!]), "the evidence was complete a moment too late");
    yield* revoked(verifier);
    assertEquals(tries, []);
  });
});

/** A webhook window that ends with the try after the first five-minute wait, and the waits until then. */
const SHORT_WINDOW = { webhookWindowMs: 811_000 };
const WAITS_TO_LAST_TRY = [1, 2, 4, 8, 16, 32, 64, 128, 256, 300];

/** Another agent over the same stores, as after a restart. */
function restarted({ runtime, agent, cdb, clock }: RunningVerifier): VerifierAgent {
  const { webhookWindowMs, evidenceWindowMs } = agent;
  return new VerifierAgent(runtime.hby, agent.reger, cdb, runtime.protocol, runtime.http, clock, {}, {
    hook: "https://hook.test/",
    webhookWindowMs,
    evidenceWindowMs,
  });
}

/** Bring the revocation of the fixture's credential, and the packet the runtime sends for it. */
function* revoked({ runtime, agent, fixture }: RunningVerifier): Operation<void> {
  fixture.registry.revoke(fixture.creder.said!);
  const events = [
    ...fixture.issuerHby.db.clonePreIter(fixture.issuer.pre),
    ...fixture.issuerReger.clonePreIter(fixture.creder.said!),
  ];
  for (const message of events) yield* runtime.reactor.processBytes(message);
  yield* runtime.protocol.processEscrowsOnce();
  agent.work.push({ kind: "exn", said: fixture.grant.grant.said! });
  yield* settled();
}

/** Present the fixture's credential once more, in a Grant of its own. */
function* presentedAgain({ runtime, agent, fixture }: RunningVerifier, message: string): Operation<string> {
  const again = ipexCredentialGrant({
    hby: fixture.issuerHby,
    hab: fixture.issuer,
    reger: fixture.issuerReger,
    recipient: fixture.verifier.pre,
    credentialSaid: fixture.creder.said!,
    message,
    options: { gvrsn: Vrsn_1_0 },
  });
  yield* runtime.reactor.processBytes(concatBytes(Counter.makeGVC(again.artifacts.acdc.genus), again.wire));
  assertExists(runtime.hby.db.exns.get([again.grant.said!]));
  agent.work.push({ kind: "exn", said: again.grant.said! });
  yield* settled();
  return again.grant.said!;
}

Deno.test("a webhook refused for 24 hours is kept as failed and is never tried again", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, clock, tries, passes, elapse, fixture } = verifier;
    const startedAt = clock.now(), credential = fixture.creder.said!;
    yield* presented(verifier);
    // Tries at 0, 1, 3 ... 511 s, every five minutes until 86311 s, and at the end of the window.
    const day = 24 * 60 * 60;
    for (const wait of WAITS_TO_LAST_TRY.slice(0, -1)) yield* elapse(wait);
    for (let second = 811; second < day; second += 300) yield* elapse(300);
    assertEquals([tries.length, tries.at(-1)![1], cdb.deadLetters().length], [296, 86_311, 0]);
    yield* elapse(88.999);
    assertEquals([tries.length, cdb.deadLetters().length], [296, 0], "one try is left");
    yield* elapse(0.001);
    assertEquals([tries.length, tries.at(-1)![1]], [297, day]);

    const [failed] = cdb.deadLetters();
    assertEquals([failed!.action, failed!.credential], ["iss", credential]);
    assertEquals(failed!.grants, [fixture.grant.grant.said!]);
    assertEquals(failed!.failures, 297);
    assertEquals([failed!.firstFailedAt, failed!.deadLetteredAt], [isoAt(startedAt), isoAt(startedAt + day * 1_000)]);
    assertEquals(failed!.lastFailure, { status: 503, reason: "HTTP 503" });
    assertEquals([failed!.payload.action, failed!.payload.actor], ["iss", fixture.issuer.pre]);
    assertEquals(failed!.payload.data.credential, credential);
    assertEquals(cdb.getCounts().dead, 1);
    assertEquals([cdb.iss.cntAll(), cdb.recv.cntAll(), cdb.ack.cntAll(), cdb.retries.cntAll()], [0, 0, 0, 0]);

    // The Grant is still held, and neither time, a packet nor a restart brings its webhook back.
    const passesAtEnd = passes();
    yield* elapse(24 * 60 * 60);
    assertEquals(passes(), passesAtEnd, "nothing is left to wake for");
    verifier.agent.work.push({ kind: "exn", said: fixture.grant.grant.said! });
    yield* settled();
    const result = yield* restarted(verifier).nextPass();
    assertEquals([result.grantsQueued, result.webhooksFailed, tries.length], [0, 0, 297]);
    assertEquals(cdb.deadLetters(), [failed]);
  });
});

Deno.test("a new Grant for a credential whose webhook was given up is delivered, and the failure stays on record", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(SHORT_WINDOW), { cdb, tries, answer, elapse, fixture } = verifier;
    yield* presented(verifier);
    for (const wait of WAITS_TO_LAST_TRY) yield* elapse(wait);
    const first = cdb.deadLetters();
    assertEquals([tries.length, first.length], [11, 1]);

    const again = yield* presentedAgain(verifier, "second time");
    assertEquals([tries.length, cdb.retries.get(["iss", fixture.creder.said!])?.failures], [12, 1], "it starts anew");
    for (const wait of WAITS_TO_LAST_TRY) yield* elapse(wait);
    const both = cdb.deadLetters();
    assertEquals(both.map(({ failures }) => failures), [11, 11]);
    assertEquals(both[1]!.grants.toSorted(), [fixture.grant.grant.said!, again].toSorted());

    answer.status = 200;
    yield* presentedAgain(verifier, "third time");
    assertEquals(tries.length, 23);
    assertExists(cdb.ack.get([fixture.creder.said!]));
    assertEquals(cdb.deadLetters(), both, "a delivery does not rewrite what failed before");
  });
});

Deno.test("a revocation webhook that is given up is kept as failed beside a presentation that was given up", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(SHORT_WINDOW), { cdb, tries, passes, elapse } = verifier;
    yield* presented(verifier);
    for (const wait of WAITS_TO_LAST_TRY) yield* elapse(wait);
    yield* revoked(verifier);
    assertEquals(tries.at(-1), ["rev", 811], "a revocation is still reported");
    for (const wait of WAITS_TO_LAST_TRY) yield* elapse(wait);
    assertEquals(tries.length, 22);
    assertEquals(cdb.deadLetters().map(({ action, failures }) => [action, failures]), [["iss", 11], ["rev", 11]]);
    const passesAtEnd = passes();
    yield* elapse(24 * 60 * 60);
    yield* restarted(verifier).nextPass();
    assertEquals([passes(), tries.length], [passesAtEnd, 22]);
  });
});

/** An agent that holds one ACDC v2 Grant, and what its source of current evidence says of it. */
interface ObservingVerifier {
  /** SAID of the Grant. */
  readonly grant: string;
  /** What the source answers from now on; nothing in it is under test here. */
  readonly source: Pick<AcdcV2Verification, "kind" | "refusal">;
  /** Bring the agent the packet of its Grant. */
  told(): Operation<void>;
  /** How often the source was asked. */
  looks(): number;
}

/** Start a second agent over the stores of `verifier` that takes the answers of a source which the test sets. */
function* observing(
  { runtime, agent, cdb, clock, fixture }: RunningVerifier,
  kind: AcdcV2Verification["kind"],
  options: Partial<VerifierAgentOptions> = {},
  validators: Record<string, VerifierBusinessValidator> = {},
): Operation<ObservingVerifier> {
  const { creder, issuer, verifier: recipient } = fixture;
  const grant = ipexExnBody(issuer.pre, "/ipex/grant", [creder], { recipient: recipient.pre, message: "v2" });
  const source: ObservingVerifier["source"] = { kind, refusal: null };
  let looks = 0;
  const acdcV2 = {
    hab: recipient,
    *verifyCurrent(): Operation<AcdcV2Verification> {
      looks++;
      return { ...source, credential: creder, observations: [] };
    },
  } as unknown as AcdcV2Verifier;
  const observer = new VerifierAgent(
    runtime.hby,
    agent.reger,
    cdb,
    runtime.protocol,
    runtime.http,
    clock,
    validators,
    { hook: "https://hook.test/", acdcV2, ...options },
  );
  runtime.hby.db.exns.pin([grant.said!], grant);
  yield* spawn(function*() {
    while (true) yield* observer.nextPass();
  });
  yield* settled();
  return {
    grant: grant.said!,
    source,
    *told() {
      observer.work.push({ kind: "exn", said: grant.said! });
      yield* settled();
    },
    looks: () => looks,
  };
}

/** Longer than either window, so that only stored due times bring the agent back. */
const RARELY = 48 * 60 * 60 * 1_000;

Deno.test("a webhook given up for an ACDC v2 Grant ends the work on that Grant, and its observer is asked no more", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, elapse, fixture } = verifier;
    const { grant, looks, told } = yield* observing(verifier, "issued", SHORT_WINDOW);
    for (const wait of WAITS_TO_LAST_TRY) yield* elapse(wait);
    assertEquals(tries.length, 11);
    const [failed] = cdb.deadLetters();
    assertEquals([failed!.credential, failed!.grants], [fixture.creder.said!, [grant]]);
    assertEquals(failed!.payload.data.grant, grant);
    assertEquals([cdb.iss.cntAll(), cdb.recv.cntAll(), cdb.retries.cntAll()], [0, 0, 0]);

    const looksAtEnd = looks();
    yield* elapse(24 * 60 * 60);
    yield* told();
    assertEquals([looks(), tries.length], [looksAtEnd, 11]);
  });
});

Deno.test("an ACDC v2 Grant whose observer gives no current evidence for an hour ends as failed", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, clock, tries, elapse, fixture } = verifier;
    const startedAt = clock.now();
    const { grant, looks, told } = yield* observing(verifier, "missing", { observeIntervalMs: RARELY });
    yield* elapse(3_599);
    assertEquals([looks(), cdb.evidenceFailures().length], [2, 0]);
    yield* elapse(1);
    const [failed] = cdb.evidenceFailures();
    assertEquals(failed!.asDict(), {
      grant,
      credential: fixture.creder.said!,
      reason: "missingObservation",
      failures: 3,
      firstFailedAt: isoAt(startedAt),
      endedAt: isoAt(startedAt + 3_600_000),
    });
    assertEquals([cdb.iss.cntAll(), cdb.retries.cntAll()], [0, 0]);
    yield* elapse(24 * 60 * 60);
    yield* told();
    assertEquals([looks(), tries.length], [3, 0]);
  });
});

Deno.test("an ACDC v2 Grant that is refused for good ends as failed at once, and names the refusal", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, clock, tries, elapse, fixture } = verifier;
    const startedAt = clock.now(), credential = fixture.creder.said!;
    const { grant, source, looks, told } = yield* observing(verifier, "missing");
    source.kind = "refused";
    source.refusal = "chainRefused";
    yield* elapse(1);
    const [failed] = cdb.evidenceFailures();
    assertEquals(failed!.asDict(), {
      grant,
      credential,
      reason: "chainRefused",
      failures: 2,
      firstFailedAt: isoAt(startedAt),
      endedAt: isoAt(startedAt + 1_000),
    });
    assertEquals([cdb.iss.cntAll(), cdb.recv.cntAll(), cdb.retries.cntAll()], [0, 0, 0]);

    // The source would approve it now, but nobody asks.
    source.kind = "issued";
    source.refusal = null;
    for (const wait of [1, 1, 24 * 60 * 60]) yield* elapse(wait);
    yield* told();
    assertEquals([looks(), tries.length, cdb.evidenceFailures().length], [2, 0, 1]);
  });
});

Deno.test("an ACDC v2 credential revoked before its presentation was delivered ends its Grant as failed", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, elapse } = verifier;
    const { source, looks } = yield* observing(verifier, "issued");
    assertEquals([tries.length, cdb.recv.cntAll()], [1, 1], "the receiver refused the presentation");
    source.kind = "revoked";
    yield* elapse(1);
    assertEquals(cdb.evidenceFailures().map(({ reason }) => reason), ["revoked"]);
    assertEquals([cdb.recv.cntAll(), cdb.retries.cntAll()], [0, 0]);
    yield* elapse(1);
    assertEquals([looks(), tries.length], [2, 1]);
  });
});

Deno.test("an ACDC v2 Grant whose schema has no validator ends at once when one is required", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, elapse } = verifier;
    const { looks } = yield* observing(verifier, "issued", { requireKnownSchemas: true });
    assertEquals(cdb.evidenceFailures().map(({ reason }) => reason), ["unknownSchema"]);
    yield* elapse(1);
    assertEquals([looks(), tries.length], [1, 0]);
  });
});

Deno.test("an ACDC v2 Grant that a validator refuses has the evidence window to satisfy it", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, elapse, fixture } = verifier;
    // A validator reads the live stores, so what it refuses now it may accept when more evidence is there.
    let isSatisfied = false;
    const validators = { [fixture.creder.schema as string]: () => isSatisfied };
    const { grant } = yield* observing(verifier, "issued", { observeIntervalMs: RARELY }, validators);
    yield* elapse(3_599);
    assertEquals([cdb.evidenceFailures().length, cdb.retries.get(["evidence", grant])?.reason], [0, "policyRefused"]);
    isSatisfied = true;
    yield* elapse(1);
    assertEquals(tries, [["iss", 3_600]], "what arrived by the last moment counts");
    assertEquals([cdb.evidenceFailures().length, cdb.retries.get(["evidence", grant])], [0, null]);
  });
});

Deno.test("an ACDC v2 Grant that a validator refuses for an hour ends as failed", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, elapse, fixture } = verifier;
    const validators = { [fixture.creder.schema as string]: () => "expected another issuer" };
    const { looks } = yield* observing(verifier, "issued", { observeIntervalMs: RARELY }, validators);
    for (const wait of [3_599, 1]) yield* elapse(wait);
    assertEquals(cdb.evidenceFailures().map(({ reason }) => reason), ["policyRefused"]);
    assertEquals([cdb.iss.cntAll(), cdb.retries.cntAll()], [0, 0]);
    yield* elapse(24 * 60 * 60);
    assertEquals([looks(), tries.length], [3, 0]);
  });
});

Deno.test("a delivered ACDC v2 Grant is observed until its revocation, also while its chain is refused", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, answer, elapse } = verifier;
    answer.status = 200;
    const { grant, source } = yield* observing(verifier, "issued");
    assertExists(cdb.ack.get([grant]));
    source.kind = "refused";
    source.refusal = "chainRefused";
    yield* elapse(1);
    yield* elapse(24 * 60 * 60);
    assertEquals(cdb.evidenceFailures(), []);
    source.kind = "revoked";
    source.refusal = null;
    yield* elapse(1);
    assertEquals(tries.map(([action]) => action), ["iss", "rev"]);
    assertExists(cdb.rack.get([grant]));
  });
});

/** Deliver the presentation of a v2 Grant and have its revocation refused once; the observer is silent from then on. */
function* revocationWithoutObserver(verifier: RunningVerifier): Operation<ObservingVerifier> {
  verifier.answer.status = 200;
  const observed = yield* observing(verifier, "issued", SHORT_WINDOW);
  verifier.answer.status = 503;
  observed.source.kind = "revoked";
  yield* verifier.elapse(1);
  assertEquals(verifier.tries, [["iss", 0], ["rev", 1]]);
  observed.source.kind = "missing";
  return observed;
}

Deno.test("an ACDC v2 revocation webhook that its observer no longer confirms ends as a dead letter", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, clock, tries, elapse, fixture } = verifier;
    const startedAt = clock.now(), { grant, looks, told } = yield* revocationWithoutObserver(verifier);
    for (const wait of WAITS_TO_LAST_TRY.slice(0, -1)) yield* elapse(wait);
    yield* elapse(299.999);
    assertEquals([cdb.deadLetters().length, cdb.revk.cntAll()], [0, 1]);
    yield* elapse(0.001);
    const [failed] = cdb.deadLetters();
    assertEquals([failed!.action, failed!.credential, failed!.grants], ["rev", fixture.creder.said!, [grant]]);
    assertEquals([failed!.payload.action, failed!.payload.data.grant], ["rev", grant]);
    assertEquals(failed!.firstFailedAt, isoAt(startedAt + 1_000));
    assertEquals(failed!.deadLetteredAt, isoAt(startedAt + 812_000));
    assertEquals(failed!.lastFailure, { status: null, reason: "The observer does not confirm the revocation now." });
    assertEquals([cdb.revk.cntAll(), cdb.retries.cntAll(), cdb.evidenceFailures().length], [0, 0, 0]);

    const looksAtEnd = looks();
    yield* elapse(24 * 60 * 60);
    yield* told();
    assertEquals([looks(), tries.length], [looksAtEnd, 2]);
  });
});

Deno.test("an ACDC v2 revocation webhook is delivered when its observer comes back within the window", async () => {
  await run(function*() {
    const verifier = yield* runningVerifier(), { cdb, tries, answer, elapse } = verifier;
    const { grant, source } = yield* revocationWithoutObserver(verifier);
    for (const wait of WAITS_TO_LAST_TRY.slice(0, -1)) yield* elapse(wait);
    answer.status = 200;
    source.kind = "revoked";
    yield* elapse(300);
    assertEquals(tries.map(([action]) => action), ["iss", "rev", "rev"]);
    assertExists(cdb.rack.get([grant]));
    assertEquals([cdb.deadLetters().length, cdb.retries.cntAll()], [0, 0]);
  });
});

/** Let the agent's own steps finish; the manual clock stands still meanwhile. */
function* settled(): Operation<void> {
  for (let turn = 0; turn < 50; turn++) yield* call(() => Promise.resolve());
}

function fixedClock() {
  return {
    now: () => Date.parse("2026-06-06T12:00:00.000Z"),
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clearTimeout: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
}
