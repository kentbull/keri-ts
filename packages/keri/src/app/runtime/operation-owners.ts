/**
 * Composition and loop of the runtime's operations owners.
 *
 * The runtime owns one `IssuanceOperations`, one
 * `PresentationOperations` and one `UnblindingOperations`, each an in-memory live table
 * with status derived from the protocol stores, and,
 * when it has a registry root owner, one `RootReplicator`. `runAgentRuntime` runs each
 * owner's `processOnce` on one fiber, woken by packets ({@link operationOwnersDo}). The owners
 * act only for operations a user began or copies already owed.
 *
 * The root replicator is a runtime reaction. It derives what is owed from state and records
 * sent copies in the Baser (`rrsn.`), so a CLI command that sends copies through its own
 * replicator shares that record with the loop and a later pass does not repeat its sends.
 */
import type { Operation } from "npm:effection@^3.6.0";
import { BaserDerivedUpdateStore, type DerivedUpdateStore } from "../../acdc/custody.ts";
import type { Regery } from "../../acdc/registraring.ts";
import type { RegistryRoot } from "../../acdc/salting.ts";
import { earliest } from "../../core/due.ts";
import type { PacketBatch, WorkPort } from "../../core/packets.ts";
import { RootReplicator } from "../credentials/root-replicator.ts";
import type { Poster } from "../delivery/forwarding.ts";
import type { Exchanger } from "../exchanges/exchanging.ts";
import type { Habery } from "../identity/habbing.ts";
import { GroupIpexOperations } from "../ipex/group-ipex.ts";
import type { CredentialViews } from "../ipex/ipex-discloser.ts";
import { type IssuanceDeps, IssuanceOperations, posterDelivery } from "../ipex/issuance.ts";
import { PresentationOperations } from "../ipex/presenting.ts";
import { UnblindingOperations } from "../ipex/unblinding-workflow.ts";
import type { Counselor } from "../multisig/counseling.ts";
import type { Multiplexor } from "../multisig/grouping.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { Reactor } from "../protocol/reactor.ts";
import type { Receiptor } from "../witness/receipting.ts";
import { type DoerPacing, type PassResult, workerDo } from "./doing.ts";
import type { IpexAuxiliaries } from "./ipex-auxiliaries.ts";
import type { RetryPolicy } from "./retry-backoff.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import type { ChangeSink } from "./workflow-contract.ts";

/** Milliseconds between the owners' passes while packets keep arriving; the cadence of the CLI drivers the loop replaced. */
export const OWNER_TOCK_MS = 50;
/** The production pacing of the owner loop. */
export const OWNER_PACING: Readonly<DoerPacing> = Object.freeze({ tockMs: OWNER_TOCK_MS });

/**
 * What an embedder may supply; every field is optional. The operation tables are in memory and their status is
 * derived from the protocol stores, so there is no store port for them.
 */
export interface OperationStores {
  /**
   * Non-secret blind-derivation coordinates for issuance and derived presentation. Defaults to
   * {@link BaserDerivedUpdateStore} over the registry environment's database, which is durable wherever the
   * registry store is; a wallet with its own table supplies that instead.
   */
  derived?: DerivedUpdateStore;
  /** The embedder's credential inventory, from which presentation selects issued and held credentials. Without it only replies and `apply` can be presented. */
  views?: CredentialViews;
  /** Receives workflow identities after commit (and, from the cue worker, KRAM refusals with their facts); defaults to the runtime's Signaler when it has one. */
  changes?: ChangeSink;
}

/** The operations owners of one runtime, additive on `AgentRuntime.operations`. */
export interface RuntimeOperations {
  readonly issuance: IssuanceOperations;
  /** A local group's v2 IPEX messages (its Admit): propose, approve, status, wait. */
  readonly groupIpex: GroupIpexOperations;
  readonly presentation: PresentationOperations;
  readonly unblinding: UnblindingOperations;
}

/** What the runtime composes for its operations owners. */
export interface ComposedOwners {
  operations: RuntimeOperations;
  rootReplicator: RootReplicator | null;
}

/** The runtime pieces the owners borrow; no AgentRuntime bundle. */
export interface OwnerParts {
  hby: Habery;
  acdc: Regery;
  exc: Exchanger;
  protocol: ProtocolProcessor;
  reactor: Reactor;
  postman: Poster;
  receiptor: Receiptor;
  ipex: IpexAuxiliaries;
  clock: RuntimeClock;
  registryRoot: RegistryRoot | null;
  /** Delegates the DH wrappers of group issuance; one owner per runtime registers. */
  mux: Multiplexor;
  /** Counsels the group anchor of a custodian's registry update. */
  counselor: Counselor;
  /** Input of the owners' loop; the owners tell it what they begin. */
  work: WorkPort;
  /** Delivery retry delays of the owners; the production policy when absent. */
  retry?: Readonly<RetryPolicy>;
  /** Milliseconds between issuer query resends; one second when absent. */
  queryResendMs?: number;
  changes?: ChangeSink;
}

/** Construct the owners over their in-memory tables; the derivation store defaults to the registry database. */
export function composeOwners(parts: OwnerParts, stores: OperationStores = {}): ComposedOwners {
  const { hby, acdc, exc, protocol, reactor, postman, receiptor, ipex, clock, registryRoot, mux, counselor, work } =
    parts;
  const changes = stores.changes ?? parts.changes, delivery = posterDelivery(postman);
  const issuance: IssuanceDeps = {
    hby,
    rgy: acdc,
    exc,
    receiptor,
    dhkes: ipex,
    reactor,
    protocol,
    delivery,
    derived: stores.derived ?? new BaserDerivedUpdateStore(acdc.store.baser),
    clock,
    changes,
    retry: parts.retry,
    queryResendMs: parts.queryResendMs,
    work,
    group: { mux, registry: { hby, protocol, postman, counselor, registryStore: acdc.store } },
  };
  const operations: RuntimeOperations = {
    issuance: new IssuanceOperations(issuance),
    groupIpex: new GroupIpexOperations({
      hby,
      rgy: acdc,
      exc,
      protocol,
      postman,
      clock,
      registry: { hby, protocol, postman, counselor, registryStore: acdc.store },
      changes,
      work,
    }),
    presentation: new PresentationOperations({
      hby,
      rgy: acdc,
      exc,
      receiptor,
      reactor,
      protocol,
      delivery,
      clock,
      derived: issuance.derived,
      views: stores.views,
      retry: parts.retry,
      changes,
      work,
    }),
    unblinding: new UnblindingOperations({
      hby,
      exc,
      unblinds: ipex,
      group: { mux, protocol },
      delivery,
      reactor,
      clock,
      retry: parts.retry,
      changes,
      work,
    }),
  };
  const rootReplicator = registryRoot
    ? new RootReplicator({ root: registryRoot, postman, clock, changes, work })
    : null;
  return { operations, rootReplicator };
}

/** What the owner loop runs: the owners, the replicator, the Deck they are fed from, the clock. */
export interface OwnerLoopParts extends ComposedOwners {
  work: WorkPort;
  clock: RuntimeClock;
}

/**
 * Run every owner on one fiber until halted.
 *
 * - a pass runs the five owners in order, and each steps every operation it holds: a step with nothing to do only
 *   reads, and an index from packet to operation would be a second place to forget an input
 * - stored rows are scanned only for what a packet names, and all of them on the first pass
 * - between passes the loop sleeps until a packet arrives or the earliest retry, resend or expiry time any owner
 *   holds; with no live operation it arms no timer
 *
 * Nothing is caught here. Every remote, network or validation outcome an owner meets is already a typed result
 * below this loop: a failed delivery is retried by its operation, and an operation that cannot go on ends `failed`
 * or `expired` alone. What escapes a pass is a real fault (a store that cannot be read or written, corrupt or
 * missing durable state such as a `MissingDurableStateError`, a `SignerNotHeldError` past a `canSign`
 * gate), and it ends the loop and with it `runAgentRuntime`. Halting the loop is not a fault: Effection halts a
 * pass by returning from it, so no error is thrown. The owners run one after another, so a delivery that does not
 * return holds the others up until it fails or its Grant deadline passes; operations already bound each delivery by
 * that deadline.
 */
export function* operationOwnersDo(owners: OwnerLoopParts, tockMs: number = OWNER_TOCK_MS): Operation<never> {
  return yield* workerDo(owners.work, owners.clock, tockMs, (packets) => ownersPass(owners, packets));
}

/** One pass of the five owners. */
function* ownersPass({ operations, rootReplicator }: ComposedOwners, packets: PacketBatch): Operation<PassResult> {
  const results: PassResult[] = [
    yield* operations.issuance.processOnce(packets),
    yield* operations.groupIpex.processOnce(packets),
    yield* operations.presentation.processOnce(packets),
    yield* operations.unblinding.processOnce(packets),
  ];
  if (rootReplicator) results.push(yield* rootReplicator.processOnce({ packets }));
  return {
    dueAt: earliest(...results.map(({ dueAt }) => dueAt)),
    progressed: results.some(({ progressed }) => progressed),
  };
}
