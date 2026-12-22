/**
 * The one worker that waits until something becomes true in the store.
 *
 * A requester hands it a typed watch (which stored condition), a reply Deck and a deadline. The watcher's input is one
 * Deck of the facts wired to it. For each fact it looks again only at the watches that fact can satisfy, and it puts
 * the result on the watch's reply Deck; at the deadline it puts a `timed-out` result there. It looks at nothing on a
 * clock except a deadline a watch holds.
 *
 * - The conditions are the kinds in `result-watches.ts`. A caller names a condition; it never passes a predicate.
 * - A watch lives in memory. A wait that ends, for any reason, takes its watch back.
 * - A wait only observes: it starts no worker, and what it waits for goes on after a timeout.
 */
import type { Operation } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { earliest, nextAfter } from "../../core/due.ts";
import { PacketBatch, type WorkPacket, WorkPort } from "../../core/packets.ts";
import { packetOrDue } from "./doing.ts";
import { type ResultWatch, type StatusOf, WATCH_RULES } from "./result-watches.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import type { FactTest, WatchReading, WatchRule } from "./watch-rule.ts";
import type { WaitResult } from "./workflow-contract.ts";

/** What the watcher puts on a reply Deck: the result, or what reading the state threw. */
type WatchAnswer<S> =
  | { readonly kind: "result"; readonly result: WaitResult<S> }
  | { readonly kind: "failed"; readonly error: unknown };

/** One watch the worker holds. */
interface HeldWatch {
  readonly watch: ResultWatch;
  readonly timeoutMs: number;
  /** When the wait is over; null when the requester ends it. */
  readonly dueAt: number | null;
  /** Read by the requester alone. */
  readonly reply: Deck<WatchAnswer<unknown>>;
  /** When the status changes by itself, from the last look. */
  changesAt: number | null;
}

/** Holds the watches of one runtime and answers them. See the module doc. */
export class ResultWatcher {
  /** Input of the worker: the facts wired to it, and `watched` for a new watch. */
  readonly work: WorkPort = new WorkPort();
  private readonly held = new Set<HeldWatch>();

  /** @param clock The runtime's clock, which every deadline is read against. */
  constructor(readonly clock: RuntimeClock) {}

  /** How many watches are held; for tests and diagnostics. */
  get pending(): number {
    return this.held.size;
  }

  /**
   * Wait until what `watch` names is true, or until `timeoutMs` has passed.
   *
   * It reads the state once first, so a condition that already holds returns at once and zero reads once. The requester
   * keeps the deadline too: a host that runs no workers, or halts them, still gets its `timed-out`.
   *
   * @param timeoutMs Null waits until the condition holds or the caller is halted.
   * @throws What reading the state throws, such as a `ValidationError` for something that is not stored.
   */
  *wait<W extends ResultWatch>(watch: W, timeoutMs: number | null): Operation<WaitResult<StatusOf<W>>> {
    const rule = ruleOf<StatusOf<W>>(watch), first = rule.read(watch);
    if (first.isReached) return { outcome: "settled", status: first.status };
    if (timeoutMs !== null && timeoutMs <= 0) return { outcome: "timed-out", status: first.status, timeoutMs };
    const reply = new Deck<WatchAnswer<StatusOf<W>>>();
    const dueAt = timeoutMs === null ? null : this.clock.now() + timeoutMs;
    const held: HeldWatch = {
      watch,
      timeoutMs: timeoutMs ?? 0,
      dueAt,
      reply: reply as Deck<WatchAnswer<unknown>>,
      changesAt: first.changesAt ?? null,
    };
    this.held.add(held);
    this.work.append({ kind: "watched" });
    try {
      yield* packetOrDue(this.clock, [reply], dueAt);
    } finally {
      this.held.delete(held);
    }
    const answer = reply.pull();
    if (answer?.kind === "failed") throw answer.error;
    return answer?.result ?? resultOf(rule.read(watch), held);
  }

  /** Answer watches until halted. Sleeps until a wired fact, a new watch or the earliest deadline held. */
  *watchDo(): Operation<never> {
    const work = new Deck<WorkPacket>([{ kind: "started" }]);
    this.work.connect(work);
    try {
      let dueAt: number | null = null;
      while (true) {
        yield* packetOrDue(this.clock, [work], dueAt);
        const packets = new PacketBatch(work.toArray());
        work.clear();
        dueAt = this.pass(packets);
      }
    } finally {
      this.work.disconnect();
    }
  }

  /**
   * One pass: look at the watches these packets can satisfy and at those whose time came.
   *
   * @returns The earliest time at which a watch has to be looked at without a fact.
   */
  private pass(packets: PacketBatch): number | null {
    const now = this.clock.now();
    for (const held of [...this.held]) {
      const isOver = held.dueAt !== null && now >= held.dueAt;
      const hasChanged = held.changesAt !== null && now >= held.changesAt;
      if (isOver || hasChanged || packets.isFull || isNamed(held.watch, packets)) this.look(held, isOver);
    }
    let dueAt: number | null = null;
    for (const held of this.held) dueAt = earliest(dueAt, held.dueAt, nextAfter(now, changeTimes(held)));
    return dueAt;
  }

  /** Read the state behind one watch, and answer it when it is reached, over, or cannot be read. */
  private look(held: HeldWatch, isOver: boolean): void {
    let reading: WatchReading<unknown>;
    try {
      reading = ruleOf(held.watch).read(held.watch);
    } catch (error) {
      this.answer(held, { kind: "failed", error });
      return;
    }
    held.changesAt = reading.changesAt ?? null;
    if (reading.isReached || isOver) this.answer(held, { kind: "result", result: resultOf(reading, held) });
  }

  /** Send the one answer of a watch and forget it. */
  private answer(held: HeldWatch, answer: WatchAnswer<unknown>): void {
    this.held.delete(held);
    held.reply.append(answer);
  }
}

/** The result a reading comes to when the wait ends with it. */
function resultOf<S>({ status, isReached }: WatchReading<S>, { timeoutMs }: HeldWatch): WaitResult<S> {
  return isReached ? { outcome: "settled", status } : { outcome: "timed-out", status, timeoutMs };
}

/** The time a watch's status changes by itself, if it does. */
function changeTimes({ changesAt }: HeldWatch): number[] {
  return changesAt === null ? [] : [changesAt];
}

/** The rule of a watch's kind; the table pairs each kind with its own watch and status types. */
function ruleOf<S>(watch: ResultWatch): WatchRule<ResultWatch, S> {
  return WATCH_RULES[watch.kind] as unknown as WatchRule<ResultWatch, S>;
}

/** Whether one of these facts can satisfy `watch`. */
function isNamed(watch: ResultWatch, packets: PacketBatch): boolean {
  const { wakes } = ruleOf(watch);
  for (const kind of Object.keys(wakes) as (keyof typeof wakes)[]) {
    const isAbout = wakes[kind] as FactTest<typeof kind, ResultWatch>;
    if (packets.of(kind).some((fact) => isAbout(fact, watch))) return true;
  }
  return false;
}
