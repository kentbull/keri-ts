/**
 * Pushing an identifier's KEL to its mailboxes as a runtime reaction: after a rotation completes, every
 * configured, active mailbox is told the new key state, because a mailbox authenticates the owner's polls
 * against the KEL it holds.
 *
 * The durable state is one record per (identifier, mailbox), `Baser.kpub`: the establishment event whose KEL
 * the mailbox last answered 2xx for, and, when publishing used up its budget, the event it gave up on. A
 * pass derives what is owed: for each local identifier (groups included) and each mailbox it has an
 * authorized role with and a URL for, a post is owed unless the record shows the identifier's latest
 * establishment event. A packet only names the identifier to derive again, and the first pass derives them all, so a
 * bare `Hab.rotate`, a member that did not sign a group event, a crash and a one-shot CLI host are all found by
 * derivation. A crash between the post and the record costs one harmless resend, since a host drops duplicate events.
 *
 * An event is published only once it is complete: fully witnessed and, for a delegated identifier, its
 * authorizing source seal is stored (`Baser.aess`). Witnesses are not told; receipting already gives them
 * the event.
 *
 * A failed post is retried with a doubling delay up to {@link KEL_PUBLISH_MAX_DELAY_MS}, in memory, and given
 * up when the next attempt would start {@link KEL_PUBLISH_BUDGET_MS} or more after the first. Giving up
 * writes `failed` to the record and a change to the sink. A timed-out entry is not retried on its own. These re-arm it:
 *
 * - a new establishment event, of the identifier or of a group's local member
 * - a served poll of that mailbox (it is evidently back)
 * - a 403 from it: it is back and lacks the KEL. A mailbox that goes on answering 403 is given up on
 *   {@link KEL_PUBLISH_BUDGET_MS} after the first one, however often it took the KEL in between; from then on a 403
 *   re-arms nothing
 * - a change to the identifier's end roles, or to the mailbox's location
 * - `prompt`
 * - the next runtime open: memory starts empty, so each owed entry gets a fresh budget
 *
 * A host that cannot take a multi-message stream (KERIpy answers 400 or 406) is recorded as told: it does
 * not authenticate polls, so nothing is lost.
 */
import { type Operation } from "npm:effection@^3.6.0";
import { nextAfter } from "../../core/due.ts";
import { PacketBatch, type PolledPacket, WorkPort } from "../../core/packets.ts";
import { dgKey } from "../../db/core/keys.ts";
import { localGroupsOf } from "../multisig/group-members.ts";
import { type DoerPacing, type PassResult, workerDo } from "../runtime/doing.ts";
import { OperationTurn } from "../runtime/operation-turn.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { RetryPolicy } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { ChangeSink, WaitResult } from "../runtime/workflow-contract.ts";
import {
  holdsHeads,
  KEL_PUBLISH_HEADER_TIMEOUT_MS,
  kelHeads,
  type KelPublishingDeps,
  type MailboxPublication,
  pinKelPublished,
  postKelToMailbox,
} from "./kel-publishing.ts";
import { authorizedMailboxes, fetchEndpointUrls, preferredUrl } from "./mailboxing.ts";

/** Most posts one `processOnce` attempts, so a first pass over a large store cannot stall the fiber. */
export const KelSendsPerPass = 4;
/** Delay after a post's first failure; doubles per attempt up to {@link KEL_PUBLISH_MAX_DELAY_MS}. */
export const KEL_PUBLISH_BASE_MS = 1_000;
export const KEL_PUBLISH_MAX_DELAY_MS = 60_000;
/** Give up when the next attempt would start more than this long after the first. */
export const KEL_PUBLISH_BUDGET_MS = 300_000;
/** The production retry policy of KEL posts: `boundMs` is the budget. */
export const DEFAULT_KEL_PUBLISH_RETRY: Readonly<RetryPolicy> = Object.freeze({
  baseMs: KEL_PUBLISH_BASE_MS,
  maxMs: KEL_PUBLISH_MAX_DELAY_MS,
  boundMs: KEL_PUBLISH_BUDGET_MS,
});
/** Milliseconds between publisher passes; retries start at one second, so a finer tock buys nothing. */
export const KEL_PUBLISHER_TOCK_MS = 250;
/** The production pacing of the publisher fiber. */
export const KEL_PUBLISHER_PACING: Readonly<DoerPacing> = Object.freeze({ tockMs: KEL_PUBLISHER_TOCK_MS });

/** Collaborators of the publisher. */
export interface KelPublisherDeps extends KelPublishingDeps {
  /** Optional sink told `{kind:"event", id:"<pre>:<sn>"}` after each attempt and when a publication is given up. */
  readonly changes?: ChangeSink;
  /** Retry delays of a failed post, and the budget after which it is given up; {@link DEFAULT_KEL_PUBLISH_RETRY} when absent. */
  readonly retry?: Readonly<RetryPolicy>;
}

/**
 * Where one (identifier, mailbox) stands: `published` (the record shows the latest establishment event),
 * `pending` (owed, being sent or waiting out a retry delay), `waiting` (owed but gated: unwitnessed,
 * unanchored or no URL) or `timed-out` (given up in this process; see the module comment for what re-arms it).
 */
export interface KelPublicationStatus {
  readonly pre: string;
  readonly mailbox: string;
  readonly state: "published" | "pending" | "waiting" | "timed-out";
  /** The establishment event the identifier's mailboxes should hold. */
  readonly said: string;
  readonly attempts: number;
  readonly lastFailure?: string;
  /** When the next attempt is due (ISO-8601), for a pending entry that has failed. */
  readonly retryAt?: string;
}

/** Every (identifier, mailbox) pair, derived from the stores at the time of the read. */
export interface KelPublisherStatus {
  readonly entries: readonly KelPublicationStatus[];
}

/** Choices of one pass. */
export interface KelPassOptions {
  /** How long each mailbox may take to answer. */
  timeoutMs?: number;
  /** What happened since the last pass; omitted, every identifier is looked at. */
  packets?: PacketBatch;
}

/** What one pass attempted, and what it leaves to do. */
export interface KelPassResult extends PassResult {
  posts: MailboxPublication[];
}

interface Derived {
  pre: string;
  mailbox: string;
  url: string | null;
  said: string;
  /** For a local group, the signing member's establishment SAID the mailbox must also hold. */
  member?: string;
  sn: number;
  published: boolean;
  hold: "unwitnessed" | "unanchored" | "no-url" | null;
}

/** Attempt budget of one (identifier, mailbox) for the events it should hold, in memory. */
interface Budget {
  /** The establishment events the budget is for: the identifier's, and a group's local member's. */
  heads: string;
  firstAt: number | null;
  attempts: number;
  lastFailure: string | null;
  retryAt: number;
  expired: boolean;
}

/** A mailbox that answers an owner's polls with 403, from the first 403 until it serves one, in memory. */
interface Refusal {
  /** The establishment events it was refusing the owner on; new ones start a new refusal. */
  heads: string;
  firstAt: number;
  /** Whether publishing to it has ended because it never stopped refusing. */
  ended: boolean;
}

const idOf = (pre: string, mailbox: string) => `${pre}/${mailbox}`;
const headsKey = (said: string, member?: string) => `${said}/${member ?? ""}`;
const headsOf = ({ said, member }: Derived) => headsKey(said, member);

/** Derives, sends and records the KEL posts a wallet's identifiers owe their mailboxes. */
export class KelPublisher {
  /** Input of the publisher's loop. */
  readonly work = new WorkPort();
  readonly #deps: KelPublisherDeps;
  readonly #budgets = new Map<string, Budget>();
  /** The mailboxes that refuse an owner's polls. A mailbox that takes the KEL and still refuses keeps its place here. */
  readonly #refusals = new Map<string, Refusal>();
  /** Who is posting each entry, so an overlapping pass skips it. */
  readonly #turns = new Map<string, OperationTurn>();
  /** Identifiers to derive again in the next pass. */
  readonly #dirty = new Set<string>();
  /**
   * What is owed as last derived, by (identifier, mailbox), including entries that are held or given up. Every input
   * of a derivation sends a packet, so an entry stays as it is until one names it.
   */
  readonly #owed = new Map<string, Derived>();

  constructor(deps: KelPublisherDeps) {
    this.#deps = deps;
  }

  /** Give `pre`'s entries a fresh budget and derive them again in the next pass. */
  prompt(pre: string): void {
    for (const id of [...this.#budgets.keys()]) if (id.startsWith(`${pre}/`)) this.#budgets.delete(id);
    this.#forgetRefusals((id) => id.startsWith(`${pre}/`));
    this.#look(pre);
  }

  /** Derive `pre` again in the next pass. */
  #look(pre: string): void {
    this.#dirty.add(pre);
    this.work.append({ kind: "prompted", pre });
  }

  /**
   * Derive the identifiers the packets name, then send up to {@link KelSendsPerPass} due posts, each within
   * `timeoutMs` for the mailbox's answer. A post is recorded when the mailbox answers 2xx; a failure is retried on the
   * schedule until the budget is used up. Never throws on a remote failure; every attempt is returned.
   */
  *processOnce(
    { timeoutMs = KEL_PUBLISH_HEADER_TIMEOUT_MS, packets = PacketBatch.full }: KelPassOptions = {},
  ): Operation<KelPassResult> {
    const { clock, hby } = this.#deps, startedAt = clock.now(), posts: MailboxPublication[] = [];
    if (hby.readonly) {
      this.#dirty.clear();
      return { posts, dueAt: null, progressed: false };
    }
    this.#take(packets);
    for (const pre of this.#dirty) this.#rederive(pre);
    this.#dirty.clear();
    for (const [id, entry] of [...this.#owed]) {
      if (posts.length >= KelSendsPerPass) break;
      const budget = this.#budget(entry);
      if (!isPostable(entry) || budget.expired || budget.retryAt > clock.now()) continue;
      const turn = this.#turns.get(id) ?? new OperationTurn(this.work);
      if (!turn.take()) continue;
      this.#turns.set(id, turn);
      try {
        const post = yield* this.#attempt(entry, entry.url!, budget, timeoutMs);
        if (post) posts.push(post);
      } finally {
        this.#turns.delete(id);
        turn.release();
      }
    }
    // A pass that used up its allowance may have left posts that are due already.
    const progressed = posts.length >= KelSendsPerPass;
    return { posts, dueAt: nextAfter(startedAt, this.#retryTimes()), progressed };
  }

  /** When each entry that waits out a retry delay may be tried again. */
  *#retryTimes(): Iterable<number> {
    for (const [id, entry] of this.#owed) {
      const budget = this.#budgets.get(id);
      if (budget && !budget.expired && isPostable(entry)) yield budget.retryAt;
    }
  }

  /** Mark the identifiers the packets name, re-arm the entries they give a reason to try again, drop dead records. */
  #take(packets: PacketBatch): void {
    const { hby } = this.#deps;
    if (packets.isFull) {
      this.#pruneAll();
      for (const { pre } of hby.habs.values()) if (pre) this.#dirty.add(pre);
    }
    for (const { pre } of packets.of("kel")) {
      this.#dirty.add(pre);
      // The local member signs a group's polls, so the group's mailboxes must hold the member's key state too.
      for (const group of localGroupsOf(hby, pre)) this.#dirty.add(group);
    }
    for (const { pre } of [...packets.of("receipt"), ...packets.of("anchored")]) this.#dirty.add(pre);
    for (const { cid } of packets.of("endRole")) {
      this.#prune(cid);
      this.#forgetRefusals((id) => id.startsWith(`${cid}/`));
      this.#rearm((entry) => entry.pre === cid);
      this.#dirty.add(cid);
    }
    for (const { eid } of packets.of("location")) {
      this.#forgetRefusals((id) => id.endsWith(`/${eid}`));
      this.#rearm(({ mailbox }) => mailbox === eid);
    }
    for (const { pre } of packets.of("habitat")) {
      this.#prune(pre);
      this.#forgetRefusals((id) => id.startsWith(`${pre}/`));
      this.#dirty.add(pre);
    }
    for (const poll of packets.of("polled")) this.#answerPoll(poll);
  }

  /** Give the matching entries that were given up a fresh budget, and derive each match again. */
  #rearm(matches: (entry: Derived) => boolean): void {
    for (const [id, entry] of this.#owed) {
      if (!matches(entry)) continue;
      if (this.#budgets.get(id)?.expired) this.#budgets.delete(id);
      this.#dirty.add(entry.pre);
    }
  }

  /** Let the next 403 of the matching mailboxes be their first. */
  #forgetRefusals(matches: (id: string) => boolean): void {
    for (const id of [...this.#refusals.keys()]) if (matches(id)) this.#refusals.delete(id);
  }

  /**
   * Act on what a poll said about a mailbox.
   *
   * - `served`: a publication to it that was given up is tried again; anything else needs no look
   * - `unauthorized`: whatever the record says it holds, it cannot authenticate the owner (it lost its state, or
   *   accepted a post it then escrowed). Forget what it was given, so the KEL is posted again. The poller reports a
   *   403 at most once per backoff period, which is also the most this posts. The refusal ends with the publication
   *   given up when it has lasted the budget of a post, see {@link KelPublisher.#giveUpRefusing}
   */
  #answerPoll({ outcome, pre, mailbox }: PolledPacket): void {
    const { clock, hby, retry = DEFAULT_KEL_PUBLISH_RETRY } = this.#deps, id = idOf(pre, mailbox);
    if (outcome === "served") {
      this.#refusals.delete(id);
      if (this.#budgets.get(id)?.expired) this.#budgets.delete(id);
      return;
    }
    const isTold = authorizedMailboxes(hby.db, pre).includes(mailbox);
    const owed = kelHeads(hby, pre);
    // A witness is polled too, and is never told.
    if (!isTold || !owed) return;
    const refusal = this.#refusal(id, headsKey(owed.d, owed.m));
    if (refusal.ended) return;
    const record = hby.db.kpub.get([pre, mailbox]);
    if (record?.d) hby.db.kpub.pin([pre, mailbox], { d: null, dt: record.dt });
    this.#dirty.add(pre);
    const isOver = clock.now() - refusal.firstAt >= retry.boundMs;
    if (isOver) this.#giveUpRefusing(refusal, pre, mailbox, owed.d);
    else this.#budgets.delete(id);
  }

  /** The refusal a 403 belongs to; new events for the mailbox to hold start a new one. */
  #refusal(id: string, heads: string): Refusal {
    const known = this.#refusals.get(id);
    if (known?.heads === heads) return known;
    const refusal = { heads, firstAt: this.#deps.clock.now(), ended: false };
    this.#refusals.set(id, refusal);
    return refusal;
  }

  /** End the publication of `said` to a mailbox that takes the KEL, or fails to, and goes on refusing its owner. */
  #giveUpRefusing(refusal: Refusal, pre: string, mailbox: string, said: string): void {
    const { hby } = this.#deps, id = idOf(pre, mailbox);
    refusal.ended = true;
    const attempts = this.#budgets.get(id)?.attempts ?? 0, lastFailure = "HTTP 403 to the owner's polls";
    const budget = { firstAt: refusal.firstAt, attempts, lastFailure, retryAt: 0, expired: true };
    this.#budgets.set(id, { heads: refusal.heads, ...budget });
    this.#recordGivenUp(pre, mailbox, said, budget);
    this.#changed(pre, hby.db.getKever(pre)!.sn);
  }

  /** Say that a publication of `pre` changed: to what waits in this runtime, then to the host's sink. */
  #changed(pre: string, sn: number): void {
    this.#deps.hby.db.facts.send({ kind: "kelPublication", pre });
    this.#deps.changes?.push({ kind: "event", id: `${pre}:${sn}` });
  }

  /** Write to the record that publishing `said` was given up, keeping what the mailbox holds. */
  #recordGivenUp(
    pre: string,
    mailbox: string,
    said: string,
    { attempts, lastFailure }: Pick<Budget, "attempts" | "lastFailure">,
  ): void {
    const { clock, hby } = this.#deps,
      dt = new Date(clock.now()).toISOString(),
      record = hby.db.kpub.get([pre, mailbox]);
    hby.db.kpub.pin([pre, mailbox], {
      d: record?.d ?? null,
      ...(record?.m ? { m: record.m } : {}),
      dt: record?.dt ?? dt,
      failed: { d: said, dt, attempts, reason: lastFailure ?? "" },
    });
  }

  /** Replace what `pre` owes with what the stores say now; a budget outlives only an entry that is still owed. */
  #rederive(pre: string): void {
    for (const id of [...this.#owed.keys()]) if (id.startsWith(`${pre}/`)) this.#owed.delete(id);
    for (const entry of this.#deriveFor(pre)) if (!entry.published) this.#owed.set(idOf(pre, entry.mailbox), entry);
    for (const id of [...this.#budgets.keys()]) {
      if (id.startsWith(`${pre}/`) && !this.#owed.has(id)) this.#budgets.delete(id);
    }
  }

  /** Pure read of every (identifier, mailbox) pair and where it stands. */
  status(): KelPublisherStatus {
    if (this.#deps.hby.readonly) return { entries: [] };
    return { entries: this.#derive().map((entry) => this.#statusOf(entry)) };
  }

  /** Pure read of one identifier's mailboxes; the cheap read for a wait on a single identifier. */
  statusOf(pre: string): KelPublicationStatus[] {
    if (this.#deps.hby.readonly) return [];
    return this.#deriveFor(pre).map((entry) => this.#statusOf(entry));
  }

  #statusOf(entry: Derived): KelPublicationStatus {
    const base = { pre: entry.pre, mailbox: entry.mailbox, said: entry.said };
    if (entry.published) return { ...base, state: "published", attempts: 0 };
    const budget = this.#budgets.get(idOf(entry.pre, entry.mailbox));
    const failed = this.#deps.hby.db.kpub.get([entry.pre, entry.mailbox])?.failed;
    if (entry.hold) return { ...base, state: "waiting", attempts: budget?.attempts ?? 0, lastFailure: entry.hold };
    if (budget?.expired) {
      return {
        ...base,
        state: "timed-out",
        attempts: failed?.attempts ?? budget.attempts,
        lastFailure: failed?.reason ?? budget.lastFailure ?? undefined,
      };
    }
    return {
      ...base,
      state: "pending",
      attempts: budget?.attempts ?? 0,
      ...(budget?.lastFailure ? { lastFailure: budget.lastFailure } : {}),
      ...(budget?.attempts ? { retryAt: new Date(budget.retryAt).toISOString() } : {}),
    };
  }

  /**
   * Observe until every mailbox of `pre` is `published` or `timed-out`, or the budget expires. Starts no
   * worker: the runtime's publisher fiber (or a host's own `processOnce`) makes the progress. A waiting entry
   * (unwitnessed, unanchored, no URL) keeps the wait open.
   */
  *waitForPublication(
    results: ResultWatcher,
    pre: string,
    { timeoutMs }: PublicationWaitOptions,
  ): Operation<WaitResult<KelPublicationStatus[]>> {
    this.#look(pre);
    return yield* results.wait({ kind: "kelPublication", publisher: this, pre }, timeoutMs);
  }

  /** The budget of `entry`; new events for the mailbox to hold start a new budget. */
  #budget(entry: Derived): Budget {
    const id = idOf(entry.pre, entry.mailbox), heads = headsOf(entry);
    let budget = this.#budgets.get(id);
    if (!budget || budget.heads !== heads) {
      budget = { heads, firstAt: null, attempts: 0, lastFailure: null, retryAt: 0, expired: false };
      this.#budgets.set(id, budget);
    }
    return budget;
  }

  /**
   * Post once, then record: the record on 2xx (or a host that cannot take the stream), a delay or give-up otherwise.
   * Null when a mailbox request has given the mailbox the KEL since the entry was derived.
   */
  *#attempt(entry: Derived, url: string, budget: Budget, timeoutMs: number): Operation<MailboxPublication | null> {
    const { clock, hby } = this.#deps, id = idOf(entry.pre, entry.mailbox);
    const heads = { d: entry.said, m: entry.member };
    if (holdsHeads(hby.db.kpub.get([entry.pre, entry.mailbox]), heads)) {
      this.#settle(id, entry);
      return null;
    }
    budget.firstAt ??= clock.now();
    const result = yield* postKelToMailbox(this.#deps, entry.pre, { eid: entry.mailbox, url }, { timeoutMs });
    const unsupported = result.outcome === "failed" && (result.status === 400 || result.status === 406);
    if (result.outcome === "told" || unsupported) {
      pinKelPublished(hby.db, entry.pre, entry.mailbox, heads, clock);
      this.#settle(id, entry);
    } else {
      budget.attempts += 1;
      budget.lastFailure = result.reason;
      const retry = this.#deps.retry ?? DEFAULT_KEL_PUBLISH_RETRY;
      const delay = Math.min(retry.baseMs * 2 ** (budget.attempts - 1), retry.maxMs);
      budget.retryAt = clock.now() + delay;
      if (budget.retryAt - budget.firstAt >= retry.boundMs) {
        budget.expired = true;
        this.#recordGivenUp(entry.pre, entry.mailbox, entry.said, budget);
      }
    }
    this.#changed(entry.pre, entry.sn);
    return result;
  }

  /** Drop a satisfied entry, unless another pass has derived a newer one meanwhile. */
  #settle(id: string, entry: Derived): void {
    if (this.#owed.get(id) !== entry) return;
    this.#owed.delete(id);
    this.#budgets.delete(id);
  }

  /** Every (identifier, mailbox) pair with an authorized role, from the stores alone. */
  #derive(): Derived[] {
    const derived: Derived[] = [];
    for (const hab of this.#deps.hby.habs.values()) if (hab.pre) derived.push(...this.#deriveFor(hab.pre));
    return derived;
  }

  /** The pairs of one identifier. */
  #deriveFor(pre: string): Derived[] {
    const { hby } = this.#deps, db = hby.db, derived: Derived[] = [];
    const hab = hby.habs.get(pre), kever = hab?.kever;
    if (!hab || !kever) return derived;
    const heads = kelHeads(hby, pre);
    if (!heads) return derived;
    const said = heads.d;
    for (const mailbox of authorizedMailboxes(db, pre)) {
      const url = preferredUrl(fetchEndpointUrls(hby, mailbox)) ?? null;
      const established = db.getEvtSerder(pre, said);
      let hold: Derived["hold"] = null;
      if (!url) hold = "no-url";
      else if (!established || !db.fullyWitnessed(established)) hold = "unwitnessed";
      else if (kever.delegated && !db.aess.get(dgKey(pre, said))) hold = "unanchored";
      derived.push({
        pre,
        mailbox,
        url,
        said,
        member: heads.m,
        sn: kever.sn,
        published: holdsHeads(db.kpub.get([pre, mailbox]), heads),
        hold,
      });
    }
    return derived;
  }

  /** Drop `pre`'s records of mailboxes whose role is no longer allowed, or all of them when the identifier is gone. */
  #prune(pre: string): void {
    const { hby } = this.#deps, db = hby.db;
    const wanted = new Set(hby.habs.has(pre) ? authorizedMailboxes(db, pre) : []);
    for (const [[, mailbox]] of [...db.kpub.getTopItemIter([pre], { topive: true })]) {
      if (!wanted.has(mailbox!)) db.kpub.rem([pre, mailbox!]);
    }
  }

  /** {@link KelPublisher.#prune} for every identifier that has a record. */
  #pruneAll(): void {
    const recorded = new Set([...this.#deps.hby.db.kpub.getTopItemIter()].map(([[pre]]) => pre!));
    for (const pre of recorded) this.#prune(pre);
  }
}

/** Whether nothing local holds a post back: the event is complete and the mailbox has a URL. */
function isPostable({ hold, url }: Derived): boolean {
  return hold === null && url !== null;
}

/**
 * Run the publisher on its own fiber until halted: it sleeps until a packet names an identifier or a retry comes due.
 * A mailbox that hangs holds up only this fiber, never the operation owners. Nothing is caught: every outcome of a
 * post (an HTTP error status, a transport failure, no answer in time) is a `failed` publication that the pass records
 * and retries, so what escapes a pass is a real fault (a store that cannot be read or written, a local group whose
 * member is missing) and it ends the loop and `runAgentRuntime`. Halting the loop returns from the pass and is not a
 * fault.
 */
export function* kelPublisherDo(
  publisher: KelPublisher,
  clock: RuntimeClock,
  tockMs: number = KEL_PUBLISHER_TOCK_MS,
): Operation<never> {
  return yield* workerDo(publisher.work, clock, tockMs, (packets) => publisher.processOnce({ packets }));
}

/** Wait choices of {@link KelPublisher.waitForPublication}. */
export interface PublicationWaitOptions {
  /** Wall-clock budget. */
  timeoutMs: number;
}

/** Wait until every mailbox of `pre` was told its KEL or given up. */
export interface KelPublicationWatch {
  readonly kind: "kelPublication";
  readonly publisher: Pick<KelPublisher, "statusOf">;
  readonly pre: string;
}

export const KEL_PUBLICATION_WATCH: WatchRule<KelPublicationWatch, KelPublicationStatus[]> = {
  wakes: {
    // A mailbox was told, or publishing to it was given up.
    kelPublication: (fact, watch) => fact.pre === watch.pre,
    // A mailbox that was still owed the KEL may no longer be one of the identifier's.
    endRole: (fact, watch) => fact.cid === watch.pre,
    // A retired identifier owes its mailboxes nothing.
    habitat: (fact, watch) => fact.pre === watch.pre,
  },
  key: ({ pre }) => pre,
  read(watch) {
    const status = watch.publisher.statusOf(watch.pre);
    return { status, isReached: status.every(isPublicationOver) };
  },
};

/** Whether nothing more is done for one mailbox. */
function isPublicationOver({ state }: KelPublicationStatus): boolean {
  return state === "published" || state === "timed-out";
}
