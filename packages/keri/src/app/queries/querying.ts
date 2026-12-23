/**
 * Finite query workflows corresponding to `keri.app.querying` doers in KERIpy.
 *
 * Each operation expresses a particular accepted-state predicate. It enqueues
 * unsigned work with WitnessInquisitor, then observes local protocol state;
 * sending a query or receiving HTTP 204 never satisfies that predicate.
 * Composition must run the sender, the fact router, the result watcher and actual reply intake alongside
 * the workflow. HTTP replies arrive through independent mailbox/direct intake;
 * TCP may process replies on the sending connection.
 *
 * Unlike KERIpy's nested DoDoers, these operations borrow one composed sender.
 * Their caller owns cancellation/deadlines and keeps the Baser open until all
 * children have joined. Cancelling a wait does not withdraw an already enqueued
 * query. There is no workflow retry timer or implicit OOBI bootstrap here.
 * Each waits through the runtime's result watcher, without a deadline of its own.
 */
import type { SealEvent } from "cesr-ts";
import type { Operation } from "effection";
import { QUERY_ANSWER_LIMIT_MS } from "../../core/requests.ts";
import type { Baser } from "../../db/basing.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { WitnessInquisitor } from "./witness-inquisitor.ts";

/** Exact event seal sought by an anchor query. */
export type QueryAnchor = ReturnType<typeof SealEvent.toSad>;

/** Identity selection shared by the concrete workflows; copied on construction. */
interface QueryOptions {
  /** Local AID endorsing the query; omission uses the sender's configured/sole Hab. */
  signer?: string;
  /** Remote attester overrides; omission uses the subject's accepted endpoint roles. */
  wits?: string[];
}

/** Snapshot the caller's attester list before the workflow starts. */
function copyOptions(options: QueryOptions): QueryOptions {
  return { signer: options.signer, wits: options.wits ? [...options.wits] : undefined };
}

/** Preserve the existing nonnegative hex query ordinal convention. */
function hexOrdinal(value: number): string {
  return Math.max(0, value).toString(16);
}

/** Wait until the accepted KEL of `pre` reaches a sequence number, never for transport or queue completion. */
export interface KeySequenceWatch {
  readonly kind: "keySequence";
  readonly db: Baser;
  readonly pre: string;
  readonly sn: number;
}

/** Wait until an accepted, fully witnessed event of `pre` holds an exact event seal. */
export interface SealingEventWatch {
  readonly kind: "sealingEvent";
  readonly db: Baser;
  readonly pre: string;
  readonly anchor: QueryAnchor;
}

/**
 * Wait until an attester's notice about the key state of `pre` is accepted, from the moment the watch begins.
 *
 * No store can say that this happened: a notice that repeats what is stored changes nothing. So the packet itself is
 * the evidence, and a look without one, such as the first, never finds the watch reached.
 */
export interface KeyStateNoticeWatch {
  readonly kind: "keyStateNotice";
  readonly pre: string;
}

/** The status is the sequence number the first accepted notice names. */
export const KEY_STATE_NOTICE_WATCH: WatchRule<KeyStateNoticeWatch, number | null> = {
  wakes: {
    keyStateNotice: (fact, watch) => fact.pre === watch.pre,
  },
  key: ({ pre }) => pre,
  read({ pre }, packets) {
    const notice = packets?.of("keyStateNotice").find((fact) => fact.pre === pre);
    return { status: notice?.sn ?? null, isReached: notice !== undefined };
  },
};

/** The status is the accepted sequence number, null without key state. */
export const KEY_SEQUENCE_WATCH: WatchRule<KeySequenceWatch, number | null> = {
  wakes: {
    kel: (fact, watch) => fact.pre === watch.pre,
  },
  key: ({ pre, sn }) => `${pre}:${sn}`,
  read({ db, pre, sn }) {
    const status = db.getKever(pre)?.sn ?? null;
    return { status, isReached: status !== null && status >= sn };
  },
};

/** The status is whether the sealing event is held. */
export const SEALING_EVENT_WATCH: WatchRule<SealingEventWatch, boolean> = {
  wakes: {
    kel: (fact, watch) => fact.pre === watch.pre,
    // The lookup passes over an event that lacks witness receipts.
    receipt: (fact, watch) => fact.pre === watch.pre,
  },
  key: ({ pre }) => pre,
  read({ db, pre, anchor }) {
    const status = db.fetchLastSealingEventByEventSeal(pre, anchor) !== null;
    return { status, isReached: status };
  },
};

/**
 * Ask an attester for current key state and recover the KEL if its notice is ahead.
 *
 * A saved KSN is a remote statement, not acceptance of the referenced KEL. A
 * matching notice completes immediately only when the local Kever has reached
 * its sequence. Otherwise a LogQuerier waits for that accepted sequence. The
 * first usable matching notice fixes this operation's target, whatever later ones say.
 * The subject needs a local Kever before a notice can drive this comparison;
 * initial evidence discovery belongs to OOBI/bootstrap composition.
 *
 * A notice accepted before the workflow began does not count; a notice is not correlated with this request, so one that
 * another query brought does.
 */
export class KeyStateNoticer {
  private readonly options: QueryOptions;

  /**
   * Bind borrowed collaborators without starting I/O.
   *
   * @param db Baser receiving accepted KEL updates from the independently running intake.
   * @param inquisitor Query sender over that same state; its delivery worker must run concurrently.
   * @param results The runtime's result watcher, which tells when a notice was accepted and when the KEL has caught up.
   * @param pre Subject AID, distinct from the local signer and selected attester.
   * @param options Local signer and optional remote attesters, never transport preferences.
   */
  constructor(
    private readonly db: Baser,
    private readonly inquisitor: WitnessInquisitor,
    private readonly results: ResultWatcher,
    readonly pre: string,
    options: QueryOptions = {},
  ) {
    this.options = copyOptions(options);
  }

  /**
   * Enqueue `ksn` and wait for the first accepted notice about `pre`, which fixes the target; the KEL is then awaited
   * directly. A notice that comes before any local key state is compared once there is some.
   *
   * The caller supervises sibling sender/receiver failures and owns cancellation;
   * stopping this operation does not withdraw already enqueued requests.
   */
  *queryDo(): Operation<void> {
    const { db, inquisitor, results, pre, options } = this;
    inquisitor.enqueue({
      pre,
      route: "ksn",
      q: { fn: "0", s: "0" },
      answerWithinMs: QUERY_ANSWER_LIMIT_MS,
      ...options,
    });
    // The watch is held before the sender can run, so the answer to this query cannot come before it.
    const notice = yield* results.wait({ kind: "keyStateNotice", pre }, null);
    yield* results.wait({ kind: "keySequence", db, pre, sn: 0 }, null);
    const accepted = db.getKever(pre)!.sn, targetSn = notice.status!;
    if (accepted < targetSn) yield* new LogQuerier(db, inquisitor, results, pre, targetSn, options).queryDo();
  }
}

/**
 * Recover a KEL through the target sequence learned from a remote key-state notice.
 * Like KERIpy LogQuerier, request logs from the beginning (`fn=0`, `s=0`) and
 * finish when the local Kever reaches the target. This is a minimum sequence
 * condition, not a promise that the remote peer has no newer events.
 */
export class LogQuerier {
  private readonly options: QueryOptions;

  /**
   * @param db Borrowed accepted-state store, kept open for the operation's lifetime.
   * @param inquisitor Concurrently running sender; this workflow does not drive it.
   * @param results The runtime's result watcher.
   * @param pre Subject whose KEL should catch up.
   * @param targetSn Minimum accepted sequence, as a number rather than wire hex text.
   * @param options Local signing AID and optional remote attester overrides.
   */
  constructor(
    private readonly db: Baser,
    private readonly inquisitor: WitnessInquisitor,
    private readonly results: ResultWatcher,
    readonly pre: string,
    readonly targetSn: number,
    options: QueryOptions = {},
  ) {
    this.options = copyOptions(options);
  }

  /** Send the initial request once and remain active until accepted state reaches the target. */
  *queryDo(): Operation<void> {
    this.inquisitor.enqueue({
      pre: this.pre,
      route: "logs",
      q: { fn: "0", s: "0" },
      answerWithinMs: QUERY_ANSWER_LIMIT_MS,
      ...this.options,
    });
    yield* this.results.wait({ kind: "keySequence", db: this.db, pre: this.pre, sn: this.targetSn }, null);
  }
}

/** {@link SeqNoQuerier} choices. */
export interface SequenceQueryOptions extends QueryOptions {
  /** First-seen ordinal to start from; zero when absent. */
  fn?: number;
}

/**
 * Request logs starting at selected KEL and first-seen ordinals.
 *
 * `s` selects the event sequence and `fn` selects first-seen replay position;
 * they are different coordinates. As in KERIpy SeqNoQuerier, completion depends
 * on accepted KEL sequence reaching targetSn, not on a first-seen cursor or a
 * transport outcome. Even an already satisfied target still enqueues the request.
 */
export class SeqNoQuerier {
  private readonly options: QueryOptions;
  private readonly fn: number;

  /**
   * @param db Borrowed accepted-state store updated by independent protocol intake.
   * @param inquisitor Concurrent sender borrowing the same accepted state.
   * @param results The runtime's result watcher.
   * @param pre Subject AID whose KEL is requested.
   * @param targetSn Numeric sequence used both in the query and the completion predicate.
   * @param options Numeric first-seen start (default zero), local signer and remote attesters.
   * Wire ordinals use lowercase hex; the existing encoder clamps negatives to zero.
   */
  constructor(
    private readonly db: Baser,
    private readonly inquisitor: WitnessInquisitor,
    private readonly results: ResultWatcher,
    readonly pre: string,
    readonly targetSn: number,
    { fn = 0, ...options }: SequenceQueryOptions = {},
  ) {
    this.fn = fn;
    this.options = copyOptions(options);
  }

  /**
   * Complete only from an accepted KEL at or beyond the requested sequence.
   *
   * @param timeoutMs How long to wait; null leaves the limit to the caller.
   * @returns False when the time ran out first.
   */
  *queryDo(timeoutMs: number | null = null): Operation<boolean> {
    this.inquisitor.enqueue({
      pre: this.pre,
      route: "logs",
      q: { fn: hexOrdinal(this.fn), s: hexOrdinal(this.targetSn) },
      answerWithinMs: QUERY_ANSWER_LIMIT_MS,
      ...this.options,
    });
    const watch: KeySequenceWatch = { kind: "keySequence", db: this.db, pre: this.pre, sn: this.targetSn };
    return (yield* this.results.wait(watch, timeoutMs)).outcome === "settled";
  }
}

/**
 * Find an accepted KEL event containing the exact supplied event seal.
 *
 * `pre` identifies the sealing KEL; anchor.i/s/d identify the event sealed in it.
 * Mere knowledge of the subject's latest sequence does not satisfy this wait.
 * Existing accepted sealing evidence completes without sending. Otherwise one
 * request is enqueued per current eligible attester, preserving the bounded
 * candidate pass needed when a retired witness never learned the anchor. This
 * differs deliberately from KERIpy's single randomly selected attester.
 */
export class AnchorQuerier {
  readonly anchor: QueryAnchor;
  private readonly options: QueryOptions;

  /**
   * @param db Borrowed store containing accepted sealing events and their indexes.
   * @param inquisitor Concurrent sender; candidates are selected when queryDo starts.
   * @param pre AID whose KEL must contain the seal.
   * @param anchor Exact event-seal fields, copied so later caller mutation cannot change the query.
   * @param options Local signing AID and optional remote attesters.
   */
  constructor(
    private readonly db: Baser,
    private readonly inquisitor: WitnessInquisitor,
    private readonly results: ResultWatcher,
    readonly pre: string,
    anchor: QueryAnchor,
    options: QueryOptions = {},
  ) {
    this.anchor = { i: anchor.i, s: anchor.s, d: anchor.d };
    this.options = copyOptions(options);
  }

  /**
   * Ask the finite candidate set once, then observe accepted sealing evidence.
   * No available candidate leaves unresolved work with the sender; it is not
   * success. The caller supplies a deadline or cancels this otherwise open wait.
   */
  *queryDo(): Operation<void> {
    if (this.db.fetchLastSealingEventByEventSeal(this.pre, this.anchor)) return;
    // Deliberate difference from KERIpy's single random choice: a retired witness
    // may never learn the seal. Preserve the tested, finite current-candidate pass.
    const attesters = this.inquisitor.attestersFor(this.pre, this.options);
    for (const src of attesters.length ? attesters : [undefined]) {
      this.inquisitor.enqueue({
        pre: this.pre,
        route: "logs",
        q: { fn: "0", s: "0", a: { ...this.anchor } },
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        src,
        ...this.options,
      });
    }
    yield* this.results.wait({ kind: "sealingEvent", db: this.db, pre: this.pre, anchor: this.anchor }, null);
  }
}
