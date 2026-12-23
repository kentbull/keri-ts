import { Ilks } from "cesr-ts";
import type { Operation } from "npm:effection@^3.6.0";
import type { DelegationWorkflowStatus } from "../../app/identity/delegating.ts";
import {
  completeEvent,
  type CompleteEventOptions,
  type EventCompletionDeps,
} from "../../app/identity/event-completion.ts";
import type { Hab, Habery } from "../../app/identity/habbing.ts";
import { KelPublisher } from "../../app/mailbox/kel-publisher.ts";
import { createProtocolProcessor } from "../../app/protocol/protocol-processing.ts";
import { createAgentRuntime } from "../../app/runtime/agent-runtime.ts";
import { systemClock } from "../../app/runtime/runtime-clock.ts";
import type { HttpClient } from "../../app/transport/http-client.ts";
import { withRuntimeWorkers } from "./runtime-workers.ts";

/** Event-completion dependencies of a command, with the publisher that tells mailboxes after a rotation. */
export interface CliEventCompletionDeps extends EventCompletionDeps {
  readonly publisher: KelPublisher;
}

/**
 * Compose event-completion dependencies for one CLI command.
 *
 * A short-lived runtime is created only when a delegated event needs workers.
 * It is lent to the library for that one scope with its workers running around
 * the library's observe-only wait, and closed on every exit path.
 */
export function cliEventCompletionDeps(hby: Habery, http: HttpClient): CliEventCompletionDeps {
  // A command has no running runtime, so it carries the publisher whose pass `completeEventOrThrow` runs.
  const publisher = new KelPublisher({ hby, http, clock: systemClock });
  return {
    hby,
    publisher,
    protocol: createProtocolProcessor(hby),
    http,
    clock: systemClock,
    *withDelegation(hab, use) {
      const runtime = yield* createAgentRuntime(hby, http, systemClock);
      try {
        return yield* withRuntimeWorkers(
          runtime,
          { hab, pollMailbox: true },
          () => use({ anchorer: runtime.delegating, results: runtime.results }),
        );
      } finally {
        yield* runtime.close();
      }
    },
  };
}

/**
 * `completeEvent` for commands: an expired delegation wait fails the command with
 * the text the CLI has always printed, and so does a delegation that ended unapproved.
 */
export function* completeEventOrThrow(
  deps: CliEventCompletionDeps,
  hab: Hab,
  sn: number,
  options: CompleteEventOptions = {},
): Operation<{ delegationPhase: DelegationWorkflowStatus["phase"] | null }> {
  const completion = yield* completeEvent(deps, hab, sn, options);
  if (completion.outcome === "timed-out") {
    throw new Error(`Runtime did not converge within ${completion.timeoutMs}ms.`);
  }
  if (completion.status.state === "expired") throw new Error("The delegator did not approve the event in time.");
  const isComplete = completion.status.state === "complete";
  // No fiber runs the publisher in a one-shot command: tell the mailboxes of a completed rotation now. A
  // mailbox that cannot be reached stays owed in the marker and the poller repairs it.
  if (isComplete && isRotation(deps.hby, hab.pre, sn)) yield* deps.publisher.processOnce();
  return completion;
}

/** Whether the accepted event of `pre` at `sn` changed its keys. */
function isRotation(hby: Habery, pre: string, sn: number): boolean {
  const said = hby.db.kels.getLast(pre, sn), ilk = said ? hby.db.getEvtSerder(pre, said)?.ilk : null;
  return ilk === Ilks.rot || ilk === Ilks.drt;
}
