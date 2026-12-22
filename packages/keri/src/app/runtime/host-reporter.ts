import { consoleLogger } from "../../core/logger.ts";
import type { HostReport } from "../../core/requests.ts";
import {
  announceDelegationRequest,
  endDelegationRequest,
  type EndedDelegationDeps,
} from "../identity/delegation-approval.ts";
import type { ChangeSink, RuntimeChange } from "./workflow-contract.ts";

/** Hands each change to the host's sink, and logs what the sink throws: a host's mistake must not end a worker. */
class GuardedSink implements ChangeSink {
  constructor(private readonly sink: ChangeSink) {}

  push(change: RuntimeChange): void {
    try {
      this.sink.push(change);
    } catch (error) {
      consoleLogger.error("The host's change sink failed", { kind: change.kind, id: change.id, error });
    }
  }
}

/**
 * Tells the host what a protocol processor reports: a refused message, and a delegated event that began or stopped waiting
 * for a local delegator.
 *
 * It is called where the processor publishes, after the commit, so a report is never held for a worker and none is lost
 * while no worker runs. These are reports and not facts because nobody else depends on them, and because one that found no
 * reader would leave a notice that nothing can answer.
 */
export class HostReporter {
  private readonly changes: ChangeSink | null;

  /** @param deps The notice store and the host's sink; either may be null. */
  constructor(private readonly deps: EndedDelegationDeps) {
    this.changes = deps.changes && new GuardedSink(deps.changes);
  }

  report(report: HostReport): void {
    if (report.kind === "refused") {
      const { refusal } = report;
      this.changes?.push({ kind: "kramRefused", id: refusal.said, refusal });
      return;
    }
    if (report.state === "waiting") announceDelegationRequest(this.changes, report.serder);
    else endDelegationRequest({ ...this.deps, changes: this.changes }, report.serder);
  }
}
