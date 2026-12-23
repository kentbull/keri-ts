/**
 * Agents that share credentials as members of groups, joined by an in-process HTTP client.
 *
 * Every agent is a composed runtime with durable stores of its own, reached at an endpoint as over the network, so the
 * code under test is the code a wallet runs. A test may stop one agent before any one of its commits, as a killed process
 * stops, and start it again from what its stores hold.
 */
import { createProtocolHandler } from "@keri-ts/hosting";
import { Diger, NumberPrimitive, parseBytes, Prefixer, type SerderACDC, type SerderKERI, Vrsn_2_0 } from "cesr-ts";
import {
  call,
  ensure,
  type Operation,
  resource,
  type Scope,
  scoped,
  sleep,
  spawn,
  suspend,
  type Task,
  useScope,
} from "effection";
import { assert, assertExists } from "jsr:@std/assert";
import { DHKE_ROUTE } from "../../../../src/acdc/dhke-wire.ts";
import { acdcmap } from "../../../../src/acdc/messaging.ts";
import type { RegBaser } from "../../../../src/acdc/regbasing.ts";
import { Regery } from "../../../../src/acdc/registraring.ts";
import type { Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import {
  approveGroupIssuance,
  approveGroupIssuanceExchange,
  approveGroupRoundProposal,
  groupIssuanceProposals,
  type GroupRoundProposal,
  groupRoundProposals,
  proposeGroupIssuance,
} from "../../../../src/app/ipex/group-issuance.ts";
import {
  approveIssuanceExchange,
  type IssuanceOperations,
  type IssuanceStatus,
  issuanceStatus,
  proposeIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import type { HttpClient, HttpRequestInit, HttpStreamResponse } from "../../../../src/app/transport/http-client.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { withIpexExchangeWindows } from "../../../../src/core/mailbox/kraming.ts";
import { interact, reply } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import type { DhkeRoundRecord } from "../../../../src/core/records.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { openLmdbRegistry } from "../../../../src/db/lmdb-stores.ts";
import { TestClock } from "./issuance-fixtures.ts";

const DAY_MS = 86_400_000;
/** The windows of a wallet that reads its mailbox late: a day for each message, and seven for an IPEX exchange. */
const KRAM = {
  enabled: true,
  caches: withIpexExchangeWindows([300_000, DAY_MS, DAY_MS, DAY_MS, DAY_MS, DAY_MS, DAY_MS]),
};
const BUDGET_MS = 20_000;

/** The error a stopped agent's stores throw at every write. */
export class Killed extends Error {}

export interface Agent {
  name: string;
  storeName: string;
  hby: Habery;
  baser: RegBaser;
  runtime: AgentRuntime;
  /** The local identifier that signs and hosts the endpoint. */
  member: Hab;
  /** The group this agent is a member of, or `member` for a party of one. */
  hab: Hab;
  /** Null while the agent is down. */
  handler: ReturnType<typeof createProtocolHandler> | null;
  host: Task<void> | null;
  /** Commits since the agent was watched. */
  commits: number;
  /** The commit before which it is killed. */
  killAt: number;
  /** Whether its stores refuse every write now. */
  isKilled: boolean;
  /** Requests it is answering. */
  serving: number;
  /** How often it was started. */
  starts: number;
}

/** One party: an agent alone, or a group with one agent for each member. */
export interface PartySpec {
  members: string[];
  /** Signing threshold of the group; every member's signature when absent. */
  isith?: string | string[];
}

/** A DH message as it reached a peer's endpoint. */
export interface SentDh {
  ilk: string;
  said: string;
  to: string;
}

export interface World {
  clock: TestClock;
  agents: Agent[];
  issuers: Agent[];
  holders: Agent[];
  /** The DH queries and replies that reached an endpoint, in order. */
  dh: SentDh[];
  /** Decides whether a request to an agent is lost. */
  loses: { to: (agent: Agent, body: Uint8Array) => boolean };
  registry: string;
  credential: SerderACDC;
  restart(agent: Agent): Operation<void>;
  stop(agent: Agent): Operation<void>;
}

export function ops(agent: Agent): IssuanceOperations {
  return agent.runtime.operations!.issuance;
}

export const statusOf = (agent: Agent, grant: string): IssuanceStatus => issuanceStatus(ops(agent), grant);

/** A status as `state/phase/needs`, for a comparison. */
export function shown(agent: Agent, grant: string): string {
  if (!isUp(agent)) return "down";
  try {
    const { state, phase, needs } = statusOf(agent, grant) as { state: string; phase?: string; needs?: string };
    return [state, phase, needs].filter((part) => part !== undefined).join("/");
  } catch (error) {
    return `none (${(error as Error).message})`;
  }
}

export function* until(isTrue: () => boolean, what: string | (() => string), ms = BUDGET_MS): Operation<void> {
  const end = Date.now() + ms;
  while (!isTrue()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === "string" ? what : what()}`);
    yield* sleep(5);
  }
}

/** Delivers each request to the endpoint of the agent its host names. */
class LocalHttp implements HttpClient {
  constructor(private readonly world: World) {}

  *request(url: string, init: HttpRequestInit = {}) {
    const response = yield* this.fetch(url, init);
    const body = new Uint8Array(yield* call(() => response.arrayBuffer()));
    return { status: response.status, ok: response.ok, headers: response.headers, body };
  }

  open(url: string, init: HttpRequestInit = {}): Operation<HttpStreamResponse> {
    const fetch = () => this.fetch(url, init);
    return resource(function*(provide) {
      const response = yield* fetch();
      yield* provide({
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        body: () => response.body ?? (async function*() {})(),
      });
    });
  }

  private *fetch(url: string, init: HttpRequestInit): Operation<Response> {
    const { agents, loses, dh } = this.world, agent = agents.find(({ name }) => new URL(url).hostname === host(name));
    const request = new Request(url, init as RequestInit), refused = new TransportError(`nobody answers at ${url}`);
    const body = new Uint8Array(yield* call(() => request.clone().arrayBuffer()));
    if (!agent?.handler || loses.to(agent, body)) throw refused;
    noteDh(dh, agent, body);
    agent.serving++;
    try {
      const answer = yield* call(() => Promise.resolve(agent.handler!(request)));
      if (agent.isKilled) throw refused;
      return answer;
    } catch (error) {
      throw agent.isKilled ? refused : error;
    } finally {
      agent.serving--;
    }
  }
}

const host = (name: string) => `${name}.test`;

function noteDh(dh: SentDh[], to: Agent, body: Uint8Array): void {
  if (body.length === 0) return;
  for (const { body: { ilk, said, ked } } of parseBytes(body)) {
    const isDh = (ilk === "qry" || ilk === "rpy") && ked?.r === DHKE_ROUTE;
    if (isDh) dh.push({ ilk: ilk!, said: said!, to: to.name });
  }
}

/**
 * Count the commits of an agent's stores, and refuse each from `killAt` on, as if the process were gone.
 *
 * A process that ends right after KRAM noted a message, and before the message was stored, never takes that message again:
 * each copy is a replay. That gap is older than groups and is every exchange's, so the kill comes one commit later.
 */
function watchCommits(agent: Agent): void {
  let wasKramNote = false;
  for (const { store } of [agent.hby.db, agent.hby.ks, agent.baser]) {
    const lmdb = store as unknown as { writing: (env: unknown) => unknown; inWriteTransaction: boolean };
    const writing = lmdb.writing.bind(lmdb);
    lmdb.writing = (env) => {
      if (!lmdb.inWriteTransaction) {
        agent.commits++;
        const isKramNote = new Error().stack!.includes("stageKram");
        if (wasKramNote && agent.commits === agent.killAt) agent.killAt++;
        wasKramNote = isKramNote;
        agent.isKilled ||= agent.commits >= agent.killAt;
        if (agent.isKilled) throw new Killed(`${agent.name} was killed before commit ${agent.commits}`);
      }
      return writing(env);
    };
  }
}

function* openStores(world: World, dir: string, name: string, storeName: string) {
  const hby = yield* createHabery({
    name: storeName,
    bran: `${name}GroupSharePasscodeABCD`,
    headDirPath: dir,
    skipConfig: true,
    skipSignator: true,
  });
  const baser = yield* openLmdbRegistry({ name: `${name}-registry`, headDirPath: dir });
  const runtime = yield* createAgentRuntime(hby, new LocalHttp(world), world.clock, {
    acdc: new Regery(hby, baser),
    kram: KRAM,
  });
  return { hby, baser, runtime };
}

function* start(agent: Agent): Operation<void> {
  agent.isKilled = false;
  agent.killAt = Infinity;
  agent.commits = 0;
  agent.starts++;
  watchCommits(agent);
  agent.runtime.ipex!.dhke(agent.hab);
  agent.handler = createProtocolHandler(agent.runtime, {
    hostedPrefixes: [agent.member.pre!, agent.hab.pre!],
    serviceHab: agent.member,
  });
}

/** Run an agent's workers in the scope of its world. One that was killed ends its own, and the test starts it again. */
function hostIn(scope: Scope, agent: Agent): void {
  const { runtime, member } = agent;
  agent.host = scope.run(function*() {
    try {
      yield* scoped(() => runAgentRuntime(runtime, { hab: member, pollMailbox: false }));
    } catch (error) {
      if (!agent.isKilled) throw error;
    }
  });
}

/** Take every accepted event of `pre` that `from` holds in at `to`. */
function* shareKel(from: Habery, pre: string, to: Habery): Operation<void> {
  for (const wire of from.db.clonePreIter(pre, 0)) {
    yield* dispatchEnvelope(envelopeFromFrame(parseBytes(wire)[0]), to.rvy, to.kevery);
  }
}

/** The signature of a group over a body, by all of `members`. */
export function groupProof(members: Agent[], body: SerderKERI): TransIdxSigGroup {
  const { pre, kever } = members[0].hab, { lastEst } = kever!;
  return new TransIdxSigGroup(
    new Prefixer({ qb64: pre! }),
    NumberPrimitive.fromNum(BigInt(lastEst.s)),
    new Diger({ qb64: lastEst.d }),
    members.flatMap(({ hab }) => hab.sign(body.raw, true)),
  );
}

function* takeAll(agents: Agent[], wire: Uint8Array, local = false): Operation<void> {
  for (const { runtime } of agents) yield* runtime.reactor.processBytes(wire, { local });
}

/** Make the members one group, whose inception they all signed. */
function* formGroup(all: Agent[], members: Agent[], isith?: string | string[]): Operation<void> {
  const smids = members.map(({ member }) => member.pre!), threshold = isith ?? `${members.length}`;
  const made = members.map(({ hby, member }) =>
    hby.makeGroupHab("group", member, smids, smids, undefined, { isith: threshold, nsith: threshold })
  );
  const wire = messagize(made[0].serder, { sigers: made.flatMap(({ sigers }) => sigers), gvrsn: Vrsn_2_0 });
  for (const { hby } of all) {
    yield* dispatchEnvelope(envelopeFromFrame(parseBytes(wire)[0], true), hby.rvy, hby.kevery);
  }
  members.forEach((agent, index) => agent.hab = made[index].hab);
}

/** Say to everybody where an agent is reached, for itself and for its group. */
function* announce(all: Agent[], party: Agent[]): Operation<void> {
  for (const { member, name, hab } of party) {
    yield* takeAll(all, member.makeLocScheme(`http://${host(name)}/`, member.pre!, "http"));
    yield* takeAll(all, member.makeEndRole(member.pre!, Roles.controller, true));
    if (hab === member) continue;
    const role = { cid: hab.pre, role: Roles.controller, eid: member.pre };
    const body = reply("/end/role/add", role, { pre: hab.pre!, pvrsn: Vrsn_2_0 });
    yield* takeAll(all, messagize(body, { tsgs: [groupProof(party, body)], gvrsn: Vrsn_2_0 }));
  }
}

/** Anchor `seals` with an interaction event of a party that everybody accepts. */
export function* anchorAll(all: Agent[], party: Agent[], seals: unknown[]): Operation<void> {
  const { said, sn } = party[0].hab.kever!, pre = party[0].hab.pre!;
  const body = interact(pre, said, sn + 1, seals, { version: Vrsn_2_0 });
  const sigers = party.flatMap(({ hab }) => hab.sign(body.raw, true));
  yield* takeAll(all, messagize(body, { sigers, gvrsn: Vrsn_2_0 }), true);
}

/** Rotate the keys of one agent's member, and tell everybody. Its group's keys stay until the group rotates. */
export function* rotateMember(all: Agent[], agent: Agent): Operation<void> {
  agent.member.rotate();
  for (const to of all) if (to !== agent) yield* shareKel(agent.hby, agent.member.pre!, to.hby);
}

/** Rotate a group to new keys of all its members, and tell everybody. */
export function* rotateGroup(all: Agent[], party: Agent[]): Operation<void> {
  for (const agent of party) yield* rotateMember(all, agent);
  const smids = party.map(({ member }) => member.pre!);
  const { isith, nsith } = { isith: `${party.length}`, nsith: `${party.length}` };
  const made = party.map(({ hby }) => hby.rotateGroupHab("group", smids, smids, { isith, nsith, version: Vrsn_2_0 }));
  const sigers = made.flatMap(({ sigers }) => sigers);
  yield* takeAll(all, messagize(made[0].serder, { sigers, gvrsn: Vrsn_2_0 }), true);
}

/** Open the agents of both parties, their groups, endpoints, and one registry of the issuer that all of them know. */
export function* openWorld(issuer: PartySpec, holder: PartySpec): Operation<World> {
  const dir = Deno.makeTempDirSync(), agents: Agent[] = [];
  yield* ensure(() => Deno.removeSync(dir, { recursive: true }));
  const scope = yield* useScope();
  const dh: SentDh[] = [];
  const world = { clock: new TestClock(), agents, dh, loses: { to: () => false } } as unknown as World;
  yield* ensure(function*() {
    for (const agent of agents) yield* world.stop(agent);
  });
  world.stop = function*(agent) {
    const { runtime, handler, host: hosted } = agent;
    if (!runtime) return;
    (agent as { runtime: AgentRuntime | null }).runtime = null;
    agent.handler = agent.host = null;
    if (hosted) yield* hosted.halt();
    // A gone process reads nothing more either, so its open requests end before its stores close.
    yield* until(() => agent.serving === 0, `${agent.name} to end its requests`);
    if (handler?.close) yield* call(() => Promise.resolve(handler.close!()));
    yield* runtime.close();
    yield* agent.hby.close();
    yield* agent.baser.close();
  };
  world.restart = function*(agent) {
    yield* world.stop(agent);
    const { member, hab, name, storeName } = agent;
    Object.assign(agent, yield* openStores(world, dir, name, storeName));
    agent.member = agent.hby.habs.get(member.pre!)!;
    agent.hab = agent.hby.habs.get(hab.pre!)!;
    yield* start(agent);
    hostIn(scope, agent);
  };
  const party = function*({ members }: PartySpec): Operation<Agent[]> {
    const opened: Agent[] = [];
    for (const name of members) {
      const storeName = `${name}-${crypto.randomUUID()}`;
      const stores = yield* openStores(world, dir, name, storeName), member = stores.hby.makeHab(name);
      const agent = {
        name,
        storeName,
        ...stores,
        member,
        hab: member,
        host: null,
        handler: null,
        serving: 0,
        starts: 0,
      } as unknown as Agent;
      agents.push(agent);
      opened.push(agent);
    }
    return opened;
  };
  const issuers = world.issuers = yield* party(issuer), holders = world.holders = yield* party(holder);
  for (const from of agents) {
    for (const to of agents) if (from !== to) yield* shareKel(from.hby, from.member.pre!, to.hby);
  }
  if (issuers.length > 1) yield* formGroup(agents, issuers, issuer.isith);
  if (holders.length > 1) yield* formGroup(agents, holders, holder.isith);
  yield* announce(agents, issuers);
  yield* announce(agents, holders);

  const [lead] = issuers, registry = lead.runtime.acdc!.makeRegistry("registry", lead.hab.pre!);
  const rip = registry.store.event(registry.regk!)!;
  yield* anchorAll(agents, issuers, [{ i: rip.said!, s: rip.sad!.n, d: rip.said! }]);
  yield* takeAll(agents, rip.raw);
  // The other members have it under the same name, as after they approved its proposal.
  for (const { runtime: { acdc } } of issuers.slice(1)) {
    acdc!.store.initializeRecords().pin("registry", { registryKey: rip.said! });
    acdc!.loadRegistries();
  }
  world.registry = rip.said!;
  world.credential = acdcmap(lead.hab.pre!, {
    regid: rip.said!,
    attribute: { d: "", i: holders[0].hab.pre, name: "Ada" },
  });
  for (const agent of agents) yield* start(agent);
  for (const agent of agents) hostIn(scope, agent);
  return world;
}

/** The first issuer proposes the Grant (a group), or sends it (alone). */
export function* propose(world: World): Operation<string> {
  const { issuers: [lead], holders, credential } = world;
  const draft = { credential, options: { recipient: holders[0].hab.pre!, message: "Issue" } };
  const isGroup = lead.hab !== lead.member;
  const { grant } = isGroup ? yield* proposeGroupIssuance(ops(lead), draft) : yield* proposeIssuance(ops(lead), draft);
  return grant;
}

/** Consent of one issuer member to the Grant another proposed. */
export function* approveGrant(agent: Agent, grant: string): Operation<void> {
  yield* until(() => isProposed(agent, grant), `${agent.name} to hold the proposal`);
  yield* approveGroupIssuance(ops(agent), grant);
}

const isProposed = (agent: Agent, grant: string) => groupIssuanceProposals(ops(agent)).some((p) => p.grant === grant);

/** Whether an agent holds the authenticated Grant. */
export const holdsGrant = (agent: Agent, grant: string) =>
  !!agent.runtime.exc.retainedInput(grant, { pending: true }) || agent.runtime.exc.complete(grant);

/** Consent of one holder to the key exchange. */
export function* approveExchange(agent: Agent, grant: string): Operation<void> {
  yield* until(() => holdsGrant(agent, grant), () => `${agent.name} to hold the Grant`);
  if (agent.hab === agent.member) approveIssuanceExchange(ops(agent), grant);
  else approveGroupIssuanceExchange(ops(agent), grant);
}

/** The proposals of one Grant's round that wait for `agent`. */
export function pendingOf(agent: Agent, grant: string): GroupRoundProposal[] {
  return groupRoundProposals(ops(agent), { grant }).filter(({ approved }) => !approved);
}

/** Wait until a proposal of `kind` waits for `agent`, and return it. */
export function* asked(agent: Agent, grant: string, kind: GroupRoundProposal["kind"]): Operation<GroupRoundProposal> {
  const find = () => pendingOf(agent, grant).find((proposal) => proposal.kind === kind);
  yield* until(() => find() !== undefined, () => `${agent.name} to be asked for ${kind}, at ${shown(agent, grant)}`);
  return find()!;
}

/** One approval of `agent`: the call a person or a host's policy makes. */
export function* approve(agent: Agent, { id }: GroupRoundProposal): Operation<void> {
  yield* approveGroupRoundProposal(ops(agent), id);
}

/**
 * Be the host of `agents` with a policy of its own: approve whatever a round asks of them. The library has none, so a test
 * without this call, or one of {@link approve}, sees nothing signed.
 */
export function* approveWhatIsAsked(agents: Agent[]): Operation<void> {
  for (const agent of agents) {
    yield* spawn(function*() {
      while (true) {
        yield* sleep(5);
        const { runtime, starts } = agent;
        if (!isUp(agent) || !runtime) continue;
        try {
          const wanted = groupRoundProposals(ops(agent)).find(({ approved, refusal }) => !approved && !refusal);
          if (wanted) yield* approve(agent, wanted);
        } catch (error) {
          // The process is gone, and its person approves again if it still asks.
          const wasStopped = !isUp(agent) || agent.starts !== starts || agent.runtime !== runtime;
          if (!wasStopped) throw error;
        }
      }
    });
  }
}

/** Everybody consents, and approves what the round asks. */
export function* consentAll(world: World): Operation<string> {
  yield* approveWhatIsAsked(world.agents);
  const grant = yield* propose(world);
  for (const agent of world.issuers.slice(1)) yield* approveGrant(agent, grant);
  for (const agent of world.holders) yield* approveExchange(agent, grant);
  return grant;
}

/** Wait until every one of `agents` accepted the Grant and holds the registry's root. */
export function* completed(world: World, grant: string, agents: Agent[] = world.agents): Operation<void> {
  const isDone = (agent: Agent) => isUp(agent) && agent.runtime.exc.complete(grant) && rootOf(world, agent) !== null;
  yield* until(
    () => agents.every(isDone),
    () => `completion: ${world.agents.map((agent) => `${agent.name} ${shown(agent, grant)}`).join(", ")}`,
  );
}

export function rootOf({ registry }: World, { hab }: Agent): string | null {
  return hab.mgr.getRegistryRoot(hab.pre!, registry)?.qb64 ?? null;
}

export function rowOf({ hby, hab }: Agent, grant: string): DhkeRoundRecord | null {
  for (const [[aid], row] of hby.db.dhrd.getTopItemIter()) {
    if (aid === hab.pre && row.grant === grant) return row;
  }
  return null;
}

type KeyTable = { getTopItemIter(): Iterable<[string[], unknown]> };

/** The secrets of rounds an agent still stores: private keys and candidate salts, and any root it has no use for. */
export function secretsOf(world: World, agent: Agent): string[] {
  const { scand, sroot } = agent.hby.ks as unknown as Record<string, KeyTable>;
  const keys = (table: KeyTable) => [...table.getTopItemIter()].map(([key]) => key.join("."));
  return rootOf(world, agent) === null ? [...keys(scand), ...keys(sroot)] : keys(scand);
}

/** Wait until no agent stores a secret of a round, then assert what one finished round leaves ({@link assertClean}). */
export function* settled(world: World, agents: Agent[] = world.agents): Operation<void> {
  yield* until(() => agents.every(isUp), "every agent to be started");
  const left = () => agents.flatMap((agent) => secretsOf(world, agent).map((key) => `${agent.name}: ${key}`));
  yield* until(() => left().length === 0, () => `secrets to be deleted: ${left().join(", ")}`, 3_000);
  assertClean(world, agents);
}

/** Assert what one finished round leaves: equal roots, one registry update, one body of each DH message, no secrets. */
export function assertClean(world: World, agents: Agent[] = world.agents): void {
  const roots = new Set(agents.map((agent) => rootOf(world, agent)));
  assert(roots.size === 1 && !roots.has(null), `every member holds the same root: ${[...roots].join()}`);
  const updates = new Set(agents.map(({ runtime }) => runtime.acdc!.store.headEvent(world.registry)?.said));
  assert(updates.size === 1, `one registry update: ${[...updates].join()}`);
  const queries = new Set(world.dh.filter(({ ilk }) => ilk === "qry").map(({ said }) => said));
  assert(queries.size === 1, `one query body reached the holder: ${queries.size}`);
  for (const agent of agents) {
    const left = secretsOf(world, agent);
    assert(left.length === 0, `${agent.name} keeps no secrets: ${left.join()}`);
  }
}

export function agentNamed({ agents }: World, name: string): Agent {
  const found = agents.find((agent) => agent.name === name);
  assertExists(found);
  return found;
}

const isUp = (agent: Agent) => agent.handler !== null && !agent.isKilled;

/** Run a consent of `agent`. A person whose agent was killed meanwhile consents again if it still asks. */
function* consentAgain(agent: Agent, consent: () => Operation<void>, isOpen: () => boolean): Operation<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    yield* until(() => isUp(agent), `${agent.name} to be started`);
    const { starts } = agent;
    try {
      if (isOpen()) yield* consent();
      return;
    } catch (error) {
      const wasKilled = agent.isKilled || agent.starts !== starts;
      if (!wasKilled) throw error;
    }
  }
  throw new Error(`${agent.name} could not consent`);
}

/** Whether `agent` still has to consent: a query that came first makes a round that waits for the person. */
function lacksConsent(agent: Agent, grant: string): boolean {
  const row = rowOf(agent, grant);
  return row === null || row.phase === "declare";
}

/** Wait until no agent stores anything for a while. */
function* quiet({ agents }: World): Operation<void> {
  const total = () => agents.reduce((sum, { commits, starts }) => sum + commits + starts, 0);
  for (let before = -1, same = 0; same < 8; before = total()) {
    yield* sleep(50);
    same = total() === before ? same + 1 : 0;
  }
}

/**
 * One whole round of `world` in which `victim` is killed before its commit `killAt` and started again, with everybody's
 * consent. Returns the commits the victim made, which without a kill is the number of points to kill it at.
 */
export function* roundWithKill(world: World, victim: Agent, killAt = Infinity): Operation<number> {
  victim.commits = 0;
  victim.killAt = killAt;
  yield* approveWhatIsAsked(world.agents);
  yield* spawn(function*() {
    yield* until(() => victim.isKilled, "nothing", Infinity);
    yield* world.restart(victim);
    // What it was told and had not stored is told again a minute later.
    for (let minutes = 0; minutes < 3; minutes++) {
      yield* quiet(world);
      world.clock.skew += 61_000;
    }
    // The stores it opened last as long as this fiber.
    yield* suspend();
  });
  let grant = "";
  for (let attempt = 0; !grant && attempt < 3; attempt++) {
    const [lead] = world.issuers;
    yield* consentAgain(lead, function*() {
      grant = [...lead.hby.db.dhrd.getTopItemIter()][0]?.[1].grant ?? (yield* propose(world));
    }, () => true);
  }
  for (const agent of world.issuers.slice(1)) {
    yield* consentAgain(agent, () => approveGrant(agent, grant), () => lacksConsent(agent, grant));
  }
  for (const agent of world.holders) {
    yield* consentAgain(agent, () => approveExchange(agent, grant), () => lacksConsent(agent, grant));
  }
  yield* completed(world, grant);
  yield* settled(world);
  return victim.commits;
}
