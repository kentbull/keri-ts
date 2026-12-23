import type { HostReport } from "../../core/requests.ts";
import {
  announceDelegationRequest,
  endDelegationRequest,
  type EndedDelegationDeps,
} from "../identity/delegation-approval.ts";

/**
 * Tells the host what a protocol processor reports: a refused message, an exchange there was no room for, and a delegated
 * event that began or stopped waiting for a local delegator.
 *
 * It is called where the processor publishes, after the commit, so a report is never held for a worker and none is lost
 * while no worker runs. These are reports and not facts because nobody else depends on them, and because one that found no
 * reader would leave a notice that nothing can answer.
 */
export class HostReporter {
  /** @param deps The notice store and the runtime's change sink, which must not throw; either may be null. */
  constructor(private readonly deps: EndedDelegationDeps) {}

  report(report: HostReport): void {
    if (report.kind === "refused") {
      const { refusal } = report;
      this.deps.changes?.push({ kind: "kramRefused", id: refusal.said, refusal });
      return;
    }
    if (report.kind === "parkedLimit") {
      const { refusal } = report;
      this.deps.changes?.push({ kind: "parkedLimit", id: refusal.said, refusal });
      return;
    }
    if (report.state === "waiting") announceDelegationRequest(this.deps.changes, report.serder);
    else endDelegationRequest(this.deps, report.serder);
  }
}
