/**
 * Shared pieces of the library workflow contract.
 *
 * Library workflows follow one shape: `begin*` is an explicit operation that
 * returns after local commit, `*Status` is a pure synchronous read, and
 * `waitFor*` only observes: it hands the runtime's result watcher (`result-watcher.ts`)
 * a typed watch and sleeps on the reply. A wait never starts runtime workers: a host that
 * already runs a runtime must not get a second poller and escrow loop. One-shot
 * hosts such as the CLI run the runtime around the wait themselves
 * (`cli/common/runtime-workers.ts`). Remote and time-driven outcomes, including
 * an expired wait, are returned values; only caller-contract, invariant and
 * infrastructure failures throw.
 */
import { action, type Operation } from "npm:effection@^3.6.0";
import { consoleLogger } from "../../core/logger.ts";
import type { KramRefused, ParkedRefusal } from "../../core/requests.ts";
import type { Signaler } from "../notifications/signaling.ts";
import type { RuntimeClock } from "./runtime-clock.ts";

/** Workflow families that publish changes. */
export type WorkflowKind =
  | "oobi"
  | "query"
  | "event"
  | "delegation"
  | "group"
  | "issuance"
  | "ipex"
  | "presentation"
  | "unblinding"
  /** A registry root copy was retained; `id` is the registry. */
  | "root";

/** Identity of a workflow whose status may have changed; consumers re-read status. */
export interface WorkflowChange {
  kind: WorkflowKind;
  id: string;
}

/**
 * A remote message this receiver's KRAM refused after its sender authenticated. Unlike a
 * {@link WorkflowChange} there is no status to re-read, so the facts ride along. `id` is the
 * refused message SAID. Transient: nothing durable backs it.
 */
export interface KramRefusedChange {
  kind: "kramRefused";
  id: string;
  refusal: KramRefused;
}

/** An exchange this store had no room for. Like a {@link KramRefusedChange} it has no status and carries its facts. */
export interface ParkedLimitChange {
  kind: "parkedLimit";
  /** SAID of the refused exchange. */
  id: string;
  refusal: ParkedRefusal;
}

/** Everything a {@link ChangeSink} receives. */
export type RuntimeChange = WorkflowChange | KramRefusedChange | ParkedLimitChange;

/** Whether a change carries facts instead of naming a status to read. */
function carriesFacts(change: RuntimeChange): change is KramRefusedChange | ParkedLimitChange {
  return change.kind === "kramRefused" || change.kind === "parkedLimit";
}

/**
 * Receiver of changes. Owners publish after their commit and never depend on what the sink does with it. A sink
 * must not throw into a workflow; a runtime wraps its host's sink in {@link GuardedSink}. A workflow change is an
 * identity to re-read; {@link KramRefusedChange} and {@link ParkedLimitChange} carry their facts instead.
 */
export interface ChangeSink {
  push(change: RuntimeChange): void;
}

/**
 * Result of a library wait. `settled` means the status reached a terminal or
 * wanted state; `timed-out` means the budget expired first. Either way `status`
 * is the status read at return, so a caller never needs a second read to explain
 * the outcome. `Timed` adds fields to the timed-out arm (default: the budget).
 */
export type WaitResult<S, Timed extends object = { timeoutMs: number }> =
  | { readonly outcome: "settled"; readonly status: S }
  | ({ readonly outcome: "timed-out"; readonly status: S } & Readonly<Timed>);

/**
 * Hands each change to the host's sink, and logs what the sink throws: a host's mistake must not end a worker.
 * `createAgentRuntime` wraps the host's sink once and gives this to every component that reports.
 */
export class GuardedSink implements ChangeSink {
  /** @param sink The host's own sink. */
  constructor(private readonly sink: ChangeSink) {}

  push(change: RuntimeChange): void {
    try {
      this.sink.push(change);
    } catch (error) {
      consoleLogger.error("The host's change sink failed", { kind: change.kind, id: change.id, error });
    }
  }
}

/** In-memory sink that records changes in order. */
export class MemoryChangeSink implements ChangeSink {
  readonly changes: RuntimeChange[] = [];
  push(change: RuntimeChange): void {
    this.changes.push(carriesFacts(change) ? change : { kind: change.kind, id: change.id });
  }
}

/**
 * Back a sink with the host's transient `Signaler`. Publishing needs no polling:
 * `push` is a synchronous append that collapses repeats of one workflow into a
 * single signal (collapse key `kind:id`). A change that carries facts adds its refusal fields to the signal
 * attributes, so a resent message collapses by SAID. Delivery is pull-based, though: the
 * Signaler has no subscriber hook, so the consumer must read `signaler.list()`.
 * A closed or failing Signaler drops the change instead of throwing: a hint must
 * never break the workflow that published it.
 */
export function signalerChangeSink(signaler: Pick<Signaler, "push">): ChangeSink {
  return {
    push: (change) => {
      const { kind, id } = change;
      try {
        const attrs = carriesFacts(change) ? { id, ...change.refusal } : { id };
        signaler.push(attrs, `/workflow/${kind}`, { ckey: `${kind}:${id}` });
      } catch {
        // Dropped on purpose; consumers re-read status and tolerate a missed hint.
      }
    },
  };
}

/**
 * Wait `milliseconds` on the host's clock, so a fake clock drives it and cancellation releases the timer.
 */
export function* waitOnClock(clock: RuntimeClock, milliseconds: number): Operation<void> {
  yield* action<void>((resolve) => {
    const timer = clock.setTimeout(resolve, milliseconds);
    return () => clock.clearTimeout(timer);
  });
}
