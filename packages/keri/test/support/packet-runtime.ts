/** Scaffolding for tests of workers that sleep on packets: a manual clock that never reaches a deadline by itself. */
import { ensure, type Operation, scoped, spawn } from "effection";
import { MtrDex, type Siger, Signer, Vrsn_2_0 } from "../../../cesr/mod.ts";
import type { Hab, Habery } from "../../src/app/identity/habbing.ts";
import { createHabery } from "../../src/app/identity/lmdb-habery.ts";
import {
  type AgentRuntime,
  type AgentRuntimeOptions,
  createAgentRuntime,
  factWiring,
} from "../../src/app/runtime/agent-runtime.ts";
import { connectFacts, disconnectFacts, factRouterDo, type FactWiring } from "../../src/app/runtime/fact-router.ts";
import { ResultWatcher } from "../../src/app/runtime/result-watcher.ts";
import { type RuntimeClock, systemClock } from "../../src/app/runtime/runtime-clock.ts";
import { runtimeTurn } from "../../src/app/runtime/runtime-turn.ts";
import { Deck } from "../../src/core/deck.ts";
import type { Fact, FactPort } from "../../src/core/packets.ts";
import { incept, reply } from "../../src/core/protocol-eventing.ts";
import { Roles } from "../../src/core/roles.ts";
import { Schemes } from "../../src/core/schemes.ts";
import { replyOf } from "./requests.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "./runtime-fakes.ts";

/** One runtime under test with the store it borrows and the clock that drives it. */
export interface PacketRuntime {
  hby: Habery;
  runtime: AgentRuntime;
  clock: ManualRuntimeClock;
}

/** One message the runtime's Poster was asked to send. */
export interface SentMessage {
  src: string;
  dest: string;
  topic: string;
  msg: Uint8Array;
}

/** Collect what the runtime's Poster is asked to send, without sending it. */
export function sentBy(runtime: AgentRuntime): SentMessage[] {
  const sent: SentMessage[] = [];
  runtime.postman.sendAll = (posts) => {
    for (const { src, dest, topic, msg } of posts) sent.push({ src, dest, topic, msg });
  };
  return sent;
}

/** Give `controller` an end role and an address, so receipts for its events have somewhere to go. */
export function reachable(runtime: AgentRuntime, controller: Hab): void {
  runtime.hby.db.ends.pin([controller.pre, Roles.controller, controller.pre], { allowed: true });
  runtime.hby.db.locs.pin([controller.pre, Schemes.http], { url: "http://controller.test/" });
}

/** Turns of the host that {@link settle} gives: more than the passes any test's packets start one after another. */
const SETTLE_TURNS = 40;

/**
 * Let the workers answer everything already sent to them, with the runtime's clock held.
 *
 * A worker gives the host one turn after each pass, so this many turns are at least as many passes of every worker.
 */
export function* settle(turns: number = SETTLE_TURNS): Operation<void> {
  for (let turn = 0; turn < turns; turn++) yield* runtimeTurn();
}

/** Advance the manual clock to a time the test is about, and let what came due run. */
export function* elapse(clock: ManualRuntimeClock, ms: number): Operation<void> {
  clock.advance(ms);
  yield* settle();
}

/** A temporary Habery that signs without stored configuration; a passcode encrypts its keeper. */
export function* temporaryHabery(bran?: string): Operation<Habery> {
  return yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true, bran });
}

/** A runtime over a fresh temporary store and a manual clock that starts at the present. */
export function* composeRuntime(options?: AgentRuntimeOptions, bran?: string): Operation<PacketRuntime> {
  const clock = new ManualRuntimeClock(Date.now());
  const hby = yield* temporaryHabery(bran);
  const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock, options);
  return { hby, runtime, clock };
}

/** The fact ports of the stores `runtime` was composed over. */
export function factPortsOf(runtime: AgentRuntime): FactPort[] {
  const ports = [runtime.hby.db.facts, runtime.hby.mgr.facts];
  if (runtime.vdr) ports.push(runtime.vdr.reger.facts);
  if (runtime.acdc) ports.push(runtime.acdc.store.baser.facts);
  if (runtime.mailboxer) ports.push(runtime.mailboxer.facts);
  return ports;
}

/** A wiring table in which no kind of fact has a reader. */
const NOTHING_WIRED: FactWiring = {
  anchored: [],
  credential: [],
  delegationAdvanced: [],
  delegationEnded: [],
  endRole: [],
  escrowed: [],
  exn: [],
  groupEvent: [],
  groupIpex: [],
  habitat: [],
  issuance: [],
  kel: [],
  kelPublication: [],
  keyStateNotice: [],
  kramStaged: [],
  location: [],
  mailStored: [],
  mailTaken: [],
  oobi: [],
  oobiEnded: [],
  presentation: [],
  receipt: [],
  registry: [],
  registryRoot: [],
  roundEnded: [],
  schema: [],
  signerHeld: [],
  telPublished: [],
  unblinding: [],
};

/** A wiring table with only the readers a test names, so that no other fact can move what it looks at. */
export function wiringOnly(readers: Partial<FactWiring> = {}): FactWiring {
  return { ...NOTHING_WIRED, ...readers };
}

/** Carry the facts committed through `ports` to the receivers of `wiring` until the scope ends. */
export function* routeStores(ports: readonly FactPort[], wiring: FactWiring): Operation<void> {
  const facts = new Deck<Fact>();
  connectFacts(ports, facts);
  yield* ensure(() => disconnectFacts(ports));
  yield* spawn(() => factRouterDo(facts, wiring));
}

/** Carry the runtime's committed facts to its workers until the scope ends; `wiring` replaces the runtime's table. */
export function* routeFacts(runtime: AgentRuntime, wiring: FactWiring = factWiring(runtime)): Operation<void> {
  yield* routeStores(factPortsOf(runtime), wiring);
}

/** Run a result watcher over the facts of `ports` until the scope ends, for a test that has stores and no runtime. */
export function* watching(ports: readonly FactPort[], clock: RuntimeClock = systemClock): Operation<ResultWatcher> {
  const results = new ResultWatcher(clock);
  yield* watchResults(results, ports);
  return results;
}

/** Run the result watcher of `runtime`, and none of its other workers, until the scope ends. */
export function* watchingRuntime(runtime: AgentRuntime): Operation<ResultWatcher> {
  yield* watchResults(runtime.results, factPortsOf(runtime));
  return runtime.results;
}

/** Feed `results` every fact of `ports` and run its loop until the scope ends. */
function* watchResults(results: ResultWatcher, ports: readonly FactPort[]): Operation<void> {
  for (const port of ports) port.connect(results.work);
  yield* ensure(() => disconnectFacts(ports));
  yield* spawn(() => results.watchDo());
}

/** Count calls of `target[method]`, keeping its behavior. */
export function counted(target: object, method: string): () => number {
  let calls = 0;
  // deno-lint-ignore no-explicit-any
  const owner = target as any, original = owner[method].bind(owner);
  owner[method] = (...args: unknown[]) => {
    calls++;
    return original(...args);
  };
  return () => calls;
}

/** Run `operation` in its own scope and return the error that ends it. */
export function* failureOf(operation: () => Operation<unknown>): Operation<Error> {
  try {
    yield* scoped(function*() {
      yield* operation();
    });
  } catch (error) {
    return error as Error;
  }
  throw new Error("The operation was expected to fail.");
}

/** A keyless habitat, its signer not yet held, and a reply only it can sign. */
export function keylessReply(hby: Habery) {
  const peer = hby.makeHab("peer");
  const signer = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
  const serder = incept([signer.verfer.qb64], { version: Vrsn_2_0, code: signer.verfer.code, nsith: "0", toad: 0 });
  const keyless = hby.makeSignedHab("keyless", undefined, {
    serder,
    sigers: [signer.sign(serder.raw, { index: 0 }) as Siger],
  });
  const body = reply("/ksn", { i: keyless.pre }, { pre: keyless.pre, pvrsn: Vrsn_2_0 });
  return { keyless, signer, answer: replyOf(body, { src: keyless.pre, dest: peer.pre }) };
}

/**
 * Take the current private keys of `hab` out of its keeper, as a store opened without them has none. The returned
 * call holds them, as a host that unlocks does.
 */
export function withholdSigners(hab: Hab): () => void {
  const pubs = hab.kever!.verfers.map((verfer) => verfer.qb64);
  // deno-lint-ignore no-explicit-any
  const mgr = hab.mgr as any;
  const signers: Signer[] = pubs.map((pub) => mgr.getSignerByPub(pub));
  for (const pub of pubs) hab.mgr.ks.pris.rem(pub);
  return () => hab.mgr.hold(signers);
}
