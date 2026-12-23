/**
 * Idle cost of agent runtimes: CPU, timer wakes and worker passes of N runtimes with nothing to do.
 *
 * `deno task bench:idle [--runtimes=7] [--seconds=10] [--lmdb] [--stuck[=query|reply|delegation|tel|watch]]`
 *
 * - By default every store is in memory, so the numbers are scheduling cost and the reads the workers make.
 * - `--lmdb` uses temporary LMDB stores.
 * - `--stuck` leaves each runtime one item that waits for something that never comes, as a long-lived agent may hold:
 *   `query` (the default) a query whose signer is absent, `reply` a reply whose signer is not held, `delegation` a
 *   delegated inception its delegator never anchors, `tel` a registry event whose issuer key state is unknown,
 *   `watch` a wait of one hour for the key state of an identifier that is never introduced.
 *
 * Timer wakes are those of the runtimes' `RuntimeClock`. Passes are those of every background worker except the
 * TEL publisher and the KRAM pruner.
 */
import { Diger, MtrDex, NumberPrimitive, type Siger, Signer, Vrsn_2_0 } from "cesr-ts";
import { ensure, main, type Operation, sleep, spawn } from "effection";
import process from "node:process";
import { type Hab, type Habery, openHabery } from "../src/app/identity/habbing.ts";
import { createHabery } from "../src/app/identity/lmdb-habery.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../src/app/runtime/agent-runtime.ts";
import { type RuntimeClock, systemClock } from "../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../src/app/transport/http-client.ts";
import { incept, reply } from "../src/core/protocol-eventing.ts";
import { incept as inceptRegistryEvent } from "../src/core/protocol-vdr-eventing.ts";
import { type AnswerRequest, QUERY_ANSWER_LIMIT_MS } from "../src/core/requests.ts";
import { MemStoreOpener } from "../src/db/core/memstore.ts";

/** Time for the first passes over new stores to finish before measuring. */
const WARMUP_MS = 2000;

/** Read `--name=value` as a positive number. */
function flag(name: string, fallback: number): number {
  const text = Deno.args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  const value = text === undefined ? fallback : Number(text);
  if (!(value > 0)) throw new RangeError(`--${name} must be a positive number`);
  return value;
}

/** An AID this host has no habitat for, so a query signed by it stays queued. */
const ABSENT_SIGNER = "EAbsentSigner00000000000000000000000000000000";

/** A key state this host never receives, so a registry event it issued stays escrowed. */
const ABSENT_ISSUER = "EAbsentIssuer00000000000000000000000000000000";

/** How long a wait of the `watch` mode lasts, in milliseconds. */
const WATCH_LIMIT_MS = 3_600_000;

/** The one item each runtime is left waiting on, or none. */
type StuckKind = "none" | "query" | "reply" | "delegation" | "tel" | "watch";

/** The kinds `--stuck` accepts. */
const STUCK_KINDS: readonly StuckKind[] = ["query", "reply", "delegation", "tel", "watch"];

/** Read `--stuck[=kind]`. */
function stuckKind(): StuckKind {
  const arg = Deno.args.find((value) => value === "--stuck" || value.startsWith("--stuck="));
  if (arg === undefined) return "none";
  const text = arg.split("=")[1] ?? "query", kind = STUCK_KINDS.find((known) => known === text);
  if (kind) return kind;
  throw new RangeError(`--stuck takes one of ${STUCK_KINDS.join(", ")}`);
}

/** What the `reply` mode leaves waiting. */
interface KeylessReply {
  keyless: Hab;
  answer: AnswerRequest;
}

/** A habitat whose signer this process does not hold, and an answer only it can sign. */
function keylessReply(hby: Habery, peer: Hab): KeylessReply {
  const signer = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
  const serder = incept([signer.verfer.qb64], { version: Vrsn_2_0, code: signer.verfer.code, nsith: "0", toad: 0 });
  const keyless = hby.makeSignedHab("keyless", undefined, {
    serder,
    sigers: [signer.sign(serder.raw, { index: 0 }) as Siger],
  });
  const body = reply("/ksn", { i: keyless.pre }, { pre: keyless.pre, pvrsn: Vrsn_2_0 });
  const answer: AnswerRequest = {
    kind: "answer",
    query: body.said!,
    src: keyless.pre,
    dest: peer.pre,
    topic: "/reply",
    parts: [{ form: "reply", serder: body }],
  };
  return { keyless, answer };
}

/** Leave `runtime` its one waiting item, and return the habitat its workers sign with, if the mode needs one. */
function leaveStuck(kind: StuckKind, hby: Habery, hab: Hab, runtime: AgentRuntime): Hab | undefined {
  if (kind === "query") {
    runtime.querying.enqueue({
      answerWithinMs: QUERY_ANSWER_LIMIT_MS,
      pre: hab.pre,
      signer: ABSENT_SIGNER,
      route: "logs",
      q: {},
    });
  }
  if (kind === "reply") {
    const { keyless, answer } = keylessReply(hby, hab);
    runtime.respondant.work.append(answer);
    return keyless;
  }
  if (kind === "delegation") {
    const delegator = hby.makeHab("delegator"), proxy = hby.makeHab("proxy");
    const delegate = hby.makeHab("delegate", undefined, { delpre: delegator.pre });
    runtime.delegating.beginLatest(delegate.pre, 0, { communicationHab: proxy });
  }
  if (kind === "tel") {
    const serder = inceptRegistryEvent(ABSENT_ISSUER, { cnfg: ["NB"], nonce: "0AAwMTIzNDU2Nzg5YWJjZGVm" });
    const decision = runtime.vdr!.tvy.processEvent({
      serder,
      seqner: new NumberPrimitive({ code: "0A", raw: new Uint8Array(16) }),
      saider: new Diger({ qb64: serder.said! }),
    });
    if (decision.kind !== "escrow") throw new Error(`The registry event did not escrow: ${decision.kind}`);
  }
  return undefined;
}

/** Count every call of `target[name]`. */
function countCalls(target: object, name: string, count: () => void): void {
  const owner = target as Record<string, (...args: unknown[]) => unknown>;
  const original = owner[name];
  owner[name] = function(this: unknown, ...args: unknown[]) {
    count();
    return original.apply(this, args);
  };
}

/** Count the passes of the runtime's workers. */
function countPasses(runtime: AgentRuntime, count: () => void): void {
  countCalls(runtime.postman, "process", count);
  countCalls(runtime.querying, "deliveryPass", count);
  countCalls(runtime.respondant, "respondOnce", count);
  countCalls(runtime.protocol, "processEscrowsOnce", count);
  countCalls(runtime.oobiery, "processNext" in runtime.oobiery ? "processNext" : "processOnce", count);
  countCalls(runtime.authenticator, "processOnce", count);
  countCalls(runtime.delegating, "processAllOnce", count);
  countCalls(runtime.counselor, "processOnce", count);
  countCalls(runtime.kelPublisher, "processOnce", count);
  countCalls(runtime.results, "pass", count);
  countCalls(runtime.mailboxPoller, "namedSubjects", count);
  // The owners' pass begins with the issuance owner's.
  if (runtime.operations) countCalls(runtime.operations.issuance, "processOnce", count);
  if (runtime.signaler) countCalls(runtime.signaler, "processOnce", count);
}

/** Open a temporary habery on LMDB or in memory. */
function* openStores(lmdb: boolean): Operation<Habery> {
  const args = { name: crypto.randomUUID(), temp: true, skipConfig: true };
  if (lmdb) return yield* createHabery(args);
  return yield* openHabery({ ...args, opener: new MemStoreOpener() });
}

/** Open one runtime with one local habitat and start its workers in the current scope. */
function* startIdleRuntime(clock: RuntimeClock, count: () => void): Operation<void> {
  const hby = yield* openStores(Deno.args.includes("--lmdb"));
  yield* ensure(() => hby.close(true));
  const hab = hby.makeHab("idle");
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock);
  const signer = leaveStuck(stuckKind(), hby, hab, runtime);
  countPasses(runtime, count);
  yield* spawn(() => runAgentRuntime(runtime, { hab: signer }));
  if (stuckKind() === "watch") {
    yield* spawn(() =>
      runtime.results.wait({ kind: "keySequence", db: hby.db, pre: ABSENT_ISSUER, sn: 0 }, WATCH_LIMIT_MS)
    );
  }
}

await main(function*() {
  const runtimes = flag("runtimes", 7);
  const seconds = flag("seconds", 10);
  let wakes = 0;
  let passes = 0;
  const countPass = () => {
    passes++;
  };
  const clock: RuntimeClock = {
    ...systemClock,
    setTimeout: (callback, ms) =>
      systemClock.setTimeout(() => {
        wakes++;
        callback();
      }, ms),
  };
  for (let i = 0; i < runtimes; i++) yield* startIdleRuntime(clock, countPass);
  yield* sleep(WARMUP_MS);

  wakes = 0;
  passes = 0;
  const before = process.cpuUsage();
  const start = performance.now();
  yield* sleep(seconds * 1000);
  const elapsedMs = performance.now() - start;
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;

  const mode = [
    Deno.args.includes("--lmdb") ? "LMDB" : "in memory",
    stuckKind() === "none" ? "" : `one stuck ${stuckKind()}`,
  ]
    .filter(Boolean).join(", ");
  console.log(`${runtimes} idle runtimes (${mode}) over ${(elapsedMs / 1000).toFixed(1)} s`);
  console.log(`CPU: ${(100 * cpuMs / elapsedMs).toFixed(2)}% of one core`);
  console.log(`timer wakes: ${(wakes * 1000 / elapsedMs).toFixed(0)} per second`);
  console.log(`worker passes: ${(passes * 1000 / elapsedMs).toFixed(0)} per second`);
});
