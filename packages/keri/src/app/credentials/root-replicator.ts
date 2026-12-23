/**
 * Root replication as a runtime reaction: `/registry/root` copies a group member owes
 * are worked out from state and sent without any command asking.
 *
 * A group's registry root is retained by one custodian, so every other current
 * member must be sent a sealed copy (KERIpy `replicate` cue, Locksmith
 * `root_replicating`). Nothing is queued durably. A pass derives what is owed: for each
 * local group, each registry whose root this member holds, and each other current
 * member (a signing one of any weight, or one that only rotates), a copy is owed unless
 * `Baser.rrsn` shows one sealed to the keys of the member's latest establishment event. A
 * new member has no row and a member that rotated has a row for its earlier event, so both
 * are owed a (re-sealed) copy. A member that signed the registry's first blinded update read the root in its
 * proposal and is owed none. The marker is written when the Poster reports a copy sent,
 * and names that event, never a root. A crash between send and marker costs one harmless resend, since
 * receiving is idempotent.
 *
 * A pass re-derives a group when a packet names it, and every group on its first pass:
 *
 * - `registryRoot`: the group's root was retained
 * - `kel`: the group's latest establishment changed (an accepted rotation), or a member's did
 * - `habitat`: the group's stored members changed; they follow accepted state once every member's KEL is known
 *
 * A packet lost in a crash is made up for by the next start. Sending a root a member already holds to the group's
 * current members is not a new consent, so nothing here asks anyone.
 *
 * A copy that cannot be prepared or delivered stays owed and is retried with a
 * process-local backoff; `status` reports it until it goes. One for a member without a key
 * that takes a sealed box is reported once and tried again only after that member rotates.
 */
import type { Operation } from "effection";
import { MemberKeyUnsupportedError } from "../../acdc/salt-sealing.ts";
import type { RegistryRoot } from "../../acdc/salting.ts";
import { Deck } from "../../core/deck.ts";
import { nextAfter } from "../../core/due.ts";
import { type Outlet, PacketBatch, type WorkPacket } from "../../core/packets.ts";
import { OpenSends, type Poster } from "../delivery/forwarding.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import { packetOrDue, type PassResult } from "../runtime/doing.ts";
import { OperationTurn } from "../runtime/operation-turn.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { ChangeSink } from "../runtime/workflow-contract.ts";
import { replicateRootCopy, type RootCopyResult, RootResealBudgetMs } from "./root-replicating.ts";

/** Most copies one `processOnce` attempts, so a first pass over a large store cannot stall the runtime. */
export const RootSendsPerPass = 4;
/** Process-local retry delay after a copy's first failed attempt; doubles per attempt up to {@link RootRetryMaxMs}. */
export const RootRetryBaseMs = 1_000;
export const RootRetryMaxMs = 300_000;

/** A copy still owed and the error of its last attempt (null before the first attempt). */
export interface OwedCopyStatus {
  group: string;
  registry: string;
  recipient: string;
  attempts: number;
  lastFailure: unknown;
}

export interface RootReplicatorStatus {
  owed: OwedCopyStatus[];
}

/** The declared collaborators; no runtime bundle. `postman.deliverDo` is run by the host. */
export interface RootReplicatorDeps {
  root: RegistryRoot;
  postman: Poster;
  clock: RuntimeClock;
  changes?: ChangeSink;
  /** Input of the loop that runs the passes, told of a prompted group; absent when the caller runs them. */
  owners?: Outlet<WorkPacket>;
}

/** Choices of one pass. */
export interface RootPassOptions {
  /** How long the pass may spend on its sends. */
  timeoutMs?: number;
  /** What happened since the last pass; omitted, every group is looked at. */
  packets?: PacketBatch;
  /**
   * Whether to wait for a due copy that another pass is sending and report its result too. A command sets it: it reports
   * every copy, and the workers that send one stop when it returns. Absent, such a copy is skipped.
   */
  awaitsOpen?: boolean;
}

/** What one pass attempted, and what it leaves to do. */
export interface RootPassResult extends PassResult {
  sends: RootCopyResult[];
}

interface Pending extends OwedCopyStatus {
  /** The recipient's establishment event when the copy became owed. */
  at: string | null;
  retryAt: number;
}

/** One copy being sent: whose turn it is, and the reply Deck of each pass that waits for its result. */
interface OpenAttempt {
  readonly turn: OperationTurn;
  readonly waiting: Deck<RootCopyResult | null>[];
}

const idOf = (group: string, registry: string, recipient: string) => [group, registry, recipient].join("/");

/**
 * What a group's owed copies depend on besides the roots it holds: its latest establishment event, its members, and
 * the establishment event of each. The members change without a new event of the group when a member's KEL arrives
 * after the event was accepted, and a member's own rotation changes its keys alone.
 */
function owedFrom(root: RegistryRoot, hab: Hab): string {
  const group = hab.pre!;
  const members = root.members(group).map((member) => `${member}=${root.sealedAt(member)}`);
  return [hab.kever!.lastEst.d, ...members].join(" ");
}

/**
 * Derives, sends and records registry root copies for a wallet's local groups.
 *
 * Holds no durable state of its own beyond `Baser.rrsn`; what is pending and the
 * backoff are process-local and rebuilt from state. `prompt` and `processOnce` are safe to repeat,
 * and overlapping `processOnce` calls never send one copy twice.
 */
export class RootReplicator {
  readonly #deps: RootReplicatorDeps;
  readonly #pending = new Map<string, Pending>();
  /** Who is sending each copy, so an overlapping pass skips it. */
  readonly #turns = new Map<string, OpenAttempt>();
  /** The copies given to the Poster whose outcome is not known yet. */
  readonly #sends: OpenSends;
  readonly #dirty = new Set<string>();
  /** Groups that retained a root. A root that arrived as a copy is left to whoever sent it. */
  readonly #retained = new Set<string>();
  /** What each group's owed copies were last derived from ({@link owedFrom}). */
  readonly #seen = new Map<string, string>();
  #pruned = false;

  constructor(deps: RootReplicatorDeps) {
    this.#deps = deps;
    this.#sends = new OpenSends(deps.postman);
  }

  /** Re-derive `group`'s owed copies on the next pass and retry its failed copies at once. */
  prompt(group: string): void {
    this.#dirty.add(group);
    for (const entry of this.#pending.values()) if (entry.group === group) entry.retryAt = 0;
    this.#deps.owners?.append({ kind: "prompted", pre: group });
  }

  /**
   * Derive what is owed, then send up to {@link RootSendsPerPass} due copies within
   * `timeoutMs`. A copy is recorded when sent and kept for retry otherwise. Never throws
   * on a remote failure; every attempt is returned. The host runs `postman.deliverDo`.
   */
  *processOnce(
    { timeoutMs = RootResealBudgetMs, packets = PacketBatch.full, awaitsOpen = false }: RootPassOptions = {},
  ): Operation<RootPassResult> {
    const { clock } = this.#deps, startedAt = clock.now(), deadline = startedAt + Math.max(timeoutMs, 0);
    this.#markDirty(packets);
    this.#refreshDirty();
    const sends: RootCopyResult[] = [];
    for (const entry of [...this.#pending.values()]) {
      if (sends.length >= RootSendsPerPass) break;
      const id = idOf(entry.group, entry.registry, entry.recipient);
      // While this pass sent or waited, another one may have sent the copy or found that it is no longer owed.
      if (this.#pending.get(id) !== entry) continue;
      if (entry.retryAt > clock.now() || !this.#canSend(entry.group)) continue;
      // It signed the update with the root after the copy became due.
      if (this.#deps.root.signedWithSalts(entry.registry, entry.recipient)) {
        this.#pending.delete(id);
        continue;
      }
      const open = this.#turns.get(id);
      if (open && awaitsOpen) {
        // The pass that sends it records the outcome.
        const result = yield* this.#resultOf(open, deadline);
        if (result) sends.push(result);
        continue;
      }
      const result = yield* this.#attempt(entry.group, entry.registry, entry.recipient, deadline);
      if (!result) continue;
      sends.push(result);
      if (result.kin === "sent") {
        this.#pending.delete(id);
      } else {
        entry.attempts += 1;
        entry.lastFailure = result.error;
        const isUnsendable = result.error instanceof MemberKeyUnsupportedError;
        entry.retryAt = isUnsendable
          ? Infinity
          : clock.now() + Math.min(RootRetryBaseMs * 2 ** (entry.attempts - 1), RootRetryMaxMs);
      }
    }
    const retries = [...this.#pending.values()].filter(({ group }) => this.#canSend(group)).map(({ retryAt }) =>
      retryAt
    );
    // A pass that used up its allowance may have left copies that are due already.
    const progressed = sends.length >= RootSendsPerPass;
    return { sends, dueAt: nextAfter(startedAt, retries), progressed };
  }

  /** The group's local member signs the copy; one that cannot sign yet keeps it without spending an attempt. */
  #canSend(group: string): boolean {
    return this.#deps.root.hby.habs.get(group)?.canSign() ?? false;
  }

  /**
   * Send each registry's root to each recipient now, whatever was sent before, as an
   * explicit command does; a sent copy is recorded like any other. `recipients` defaults
   * to every other current member.
   */
  *send(
    ghab: Hab,
    registries: readonly string[],
    { recipients, timeoutMs }: { recipients?: readonly string[]; timeoutMs: number },
  ): Operation<RootCopyResult[]> {
    const { root, clock } = this.#deps, gid = ghab.pre!, deadline = clock.now() + Math.max(timeoutMs, 0);
    const sender = localGroupMember(root.hby, gid).pre;
    const targets = recipients ?? root.members(gid).filter(aid => aid !== sender);
    const results: RootCopyResult[] = [];
    for (const registry of registries) {
      for (const recipient of targets) {
        const result = yield* this.#attempt(gid, registry, recipient, deadline);
        if (result) results.push(result);
      }
    }
    return results;
  }

  /** Whether a copy is owed or a group is waiting to be re-derived; in memory, reads no store. */
  pending(): boolean {
    return this.#pending.size > 0 || this.#dirty.size > 0;
  }

  /** Pure read: what is owed and why it has not gone yet. */
  status(): RootReplicatorStatus {
    return {
      owed: [...this.#pending.values()].map(({ retryAt: _retryAt, at: _at, ...entry }) => ({ ...entry })),
    };
  }

  /** Deliver one copy unless an overlapping call already is; record it when sent. */
  *#attempt(group: string, registry: string, recipient: string, deadline: number): Operation<RootCopyResult | null> {
    const { root, postman, clock, changes } = this.#deps, id = idOf(group, registry, recipient);
    const open = this.#turns.get(id) ?? { turn: new OperationTurn(this.#deps.owners), waiting: [] };
    if (!open.turn.take()) return null;
    this.#turns.set(id, open);
    let result: RootCopyResult | null = null;
    try {
      const at = root.sealedAt(recipient);
      result = yield* replicateRootCopy(root, postman, clock, group, registry, recipient, deadline, this.#sends);
      if (result.kin === "sent" && at) {
        root.hby.db.rrsn.pin([group, registry, recipient], { at, dt: new Date(clock.now()).toISOString() });
      }
      changes?.push({ kind: "group", id: group });
      return result;
    } finally {
      this.#turns.delete(id);
      open.turn.release();
      for (const reply of open.waiting) reply.append(result);
    }
  }

  /** The result of a copy another pass is sending; null when that pass was halted or `deadline` came first. */
  *#resultOf(open: OpenAttempt, deadline: number): Operation<RootCopyResult | null> {
    const reply = new Deck<RootCopyResult | null>();
    open.waiting.push(reply);
    yield* packetOrDue(this.#deps.clock, [reply], deadline);
    return reply.pull() ?? null;
  }

  /** Note the groups whose owed copies the packets may have changed. */
  #markDirty(packets: PacketBatch): void {
    if (packets.isFull) {
      this.#pruneMarkers();
      for (const group of this.#localGroups()) this.#dirty.add(group.pre!);
      return;
    }
    for (const { aid } of packets.of("registryRoot")) this.#retained.add(aid);
    const changed = new Set([...packets.of("kel"), ...packets.of("habitat")].map(({ pre }) => pre));
    if (changed.size === 0) return;
    for (const group of this.#localGroups()) {
      const isNamed = changed.has(group.pre!)
        || this.#deps.root.members(group.pre!).some((member) => changed.has(member));
      // Most events of a group or a member change neither who holds a copy nor the keys it is sealed to.
      if (isNamed && this.#seen.get(group.pre!) !== owedFrom(this.#deps.root, group)) this.#dirty.add(group.pre!);
    }
  }

  /** The local groups with an accepted event. */
  #localGroups(): Hab[] {
    const { hby } = this.#deps.root;
    return [...hby.habs.values()].filter((hab) => hab.kever && isLocalGroupHab(hby, hab));
  }

  /** Drop the markers of groups that are gone, once per process. */
  #pruneMarkers(): void {
    if (this.#pruned) return;
    this.#pruned = true;
    const { db } = this.#deps.root.hby;
    for (const [[group]] of [...db.rrsn.getTopItemIter()]) {
      if (!db.getHab(group)?.mid) db.rrsn.trim(group, { topive: true });
    }
  }

  /** Re-derive the owed copies of each noted group that is local and has an accepted event. */
  #refreshDirty(): void {
    const { root } = this.#deps, groups = new Map(this.#localGroups().map((hab) => [hab.pre!, hab]));
    for (const pre of new Set([...this.#dirty, ...this.#retained])) {
      const hab = groups.get(pre);
      if (!hab) continue;
      const isWhole = this.#dirty.has(pre);
      if (isWhole) this.#seen.set(pre, owedFrom(root, hab));
      this.#derive(pre, isWhole ? new Set() : root.copied(pre));
    }
    this.#dirty.clear();
    this.#retained.clear();
  }

  /**
   * Replace `group`'s pending copies with those its held roots and current members owe, and drop stale markers.
   *
   * @param left Registries whose copies are left to another member: nothing new is owed for them.
   */
  #derive(group: string, left: ReadonlySet<string>): void {
    const { root, changes } = this.#deps, db = root.hby.db;
    const sender = localGroupMember(root.hby, group).pre, registries = root.held(group);
    const members = root.members(group).filter(aid => aid !== sender);
    const wanted = new Set<string>(), before = this.#pending.size;
    let isChanged = false;
    for (const registry of registries) {
      for (const recipient of members) {
        if (root.signedWithSalts(registry, recipient)) continue;
        const id = idOf(group, registry, recipient), at = root.sealedAt(recipient);
        wanted.add(id);
        // What failed for the keys a member had says nothing about its new ones.
        const isWaiting = this.#pending.get(id)?.at === at;
        if (db.rrsn.get([group, registry, recipient])?.at === at) {
          this.#pending.delete(id);
        } else if (!isWaiting && !left.has(registry)) {
          isChanged = true;
          this.#pending.set(id, { group, registry, recipient, at, attempts: 0, lastFailure: null, retryAt: 0 });
        }
      }
    }
    for (const [id, entry] of [...this.#pending]) {
      if (entry.group === group && !wanted.has(id)) this.#pending.delete(id);
    }
    for (const [[, registry, recipient]] of [...db.rrsn.getTopItemIter(group, { topive: true })]) {
      if (!wanted.has(idOf(group, registry, recipient))) db.rrsn.rem([group, registry, recipient]);
    }
    if (isChanged || this.#pending.size !== before) changes?.push({ kind: "group", id: group });
  }
}
