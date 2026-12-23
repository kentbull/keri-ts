/**
 * The one worker that waits until something becomes true in the store.
 *
 * A requester hands it a typed watch (which stored condition) and a reply Deck. The watcher's input is one Deck of the
 * facts wired to it. For each fact it looks again only at the watches that fact can satisfy, and it puts the status of
 * a watch that is reached on its reply Deck. It looks at nothing on a clock except a status that changes at a stored
 * time.
 *
 * The requester keeps the deadline, and reads the state a last time when it comes: telling a caller "timed out" about a
 * condition that holds would be wrong. When that read finds the condition true, the packet that should have ended the
 * wait never came. That is a defect in the wiring, so it is logged as an error and counted in
 * {@link ResultWatcher.missedPackets}.
 *
 * - The conditions are the kinds in `result-watches.ts`. A caller names a condition; it never passes a predicate.
 * - A watch lives in memory. A wait that ends, for any reason, takes its watch back.
 * - A wait only observes: it starts no worker, and what it waits for goes on after a timeout.
 */
import type { Operation } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { nextAfter } from "../../core/due.ts";
import { consoleLogger } from "../../core/logger.ts";
import { PacketBatch, type WorkPacket, WorkPort } from "../../core/packets.ts";
import { packetOrDue } from "./doing.ts";
import { type ResultWatch, type StatusOf, WATCH_RULES } from "./result-watches.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import type { FactTest, WatchReading, WatchRule } from "./watch-rule.ts";
import type { WaitResult } from "./workflow-contract.ts";

/** What the watcher puts on a reply Deck: the status that was wanted, or what reading the state threw. */
type WatchAnswer<S> =
  | { readonly kind: "reached"; readonly status: S }
  | { readonly kind: "failed"; readonly error: unknown };

/** One watch the worker holds. */
interface HeldWatch {
  readonly watch: ResultWatch;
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
  private missed = 0;

  /** @param clock The runtime's clock, which every deadline is read against. */
  constructor(readonly clock: RuntimeClock) {}

  /** How many watches are held; for tests and diagnostics. */
  get pending(): number {
    return this.held.size;
  }

  /** Whether the worker runs, so whether a host's workers can bring what a wait is for. */
  get isRunning(): boolean {
    return this.work.isConnected;
  }

  /**
   * How many waits slept to their deadline although what they waited for was true. It is 0 unless a fact is not sent,
   * or was still on its way in the very instant of the deadline.
   */
  get missedPackets(): number {
    return this.missed;
  }

  /**
   * Wait until what `watch` names is true, or until `timeoutMs` has passed.
   *
   * It reads the state once first, so a condition that already holds returns at once and zero reads once. The deadline
   * does not depend on the worker: a host that runs no workers, or halts them, still gets its `timed-out`.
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
    if (answer) return { outcome: "settled", status: answer.status };
    const last = rule.read(watch);
    // Without an answer the deadline ended the wait, so there is one.
    if (!last.isReached) return { outcome: "timed-out", status: last.status, timeoutMs: timeoutMs! };
    if (!hasChangedByTime(held, this.clock.now())) this.reportMissed(watch, timeoutMs!);
    return { outcome: "settled", status: last.status };
  }

  /** Count and log a wait that no packet ended although its condition was true. */
  private reportMissed(watch: ResultWatch, timeoutMs: number): void {
    this.missed++;
    consoleLogger.error("A wait slept to its deadline although its condition was true: no packet announced it", {
      watch: watch.kind,
      key: ruleOf(watch).key(watch),
      timeoutMs,
    });
  }

  /** Answer watches until halted. Sleeps until a wired fact, a new watch or a time at which a status changes by itself. */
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
   * One pass: look at the watches these packets can satisfy and at those whose status has changed by itself.
   *
   * @returns The earliest time at which a watch has to be looked at without a fact.
   */
  private pass(packets: PacketBatch): number | null {
    const now = this.clock.now();
    for (const held of [...this.held]) {
      if (packets.isFull || hasChangedByTime(held, now) || isNamed(held.watch, packets)) this.look(held, packets);
    }
    return nextAfter(now, this.changeTimes());
  }

  /** The times at which the status of a held watch changes by itself. */
  private *changeTimes(): Iterable<number> {
    for (const { changesAt } of this.held) if (changesAt !== null) yield changesAt;
  }

  /** Read the state behind one watch, and answer it when it is reached or cannot be read. */
  private look(held: HeldWatch, packets: PacketBatch): void {
    let reading: WatchReading<unknown>;
    try {
      reading = ruleOf(held.watch).read(held.watch, packets);
    } catch (error) {
      this.answer(held, { kind: "failed", error });
      return;
    }
    held.changesAt = reading.changesAt ?? null;
    if (reading.isReached) this.answer(held, { kind: "reached", status: reading.status });
  }

  /** Send the one answer of a watch and forget it. */
  private answer(held: HeldWatch, answer: WatchAnswer<unknown>): void {
    this.held.delete(held);
    held.reply.append(answer);
  }
}

/** Whether the status of a watch has changed by itself since the last look at it, so no packet announces it. */
function hasChangedByTime({ changesAt }: HeldWatch, now: number): boolean {
  return changesAt !== null && now >= changesAt;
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
