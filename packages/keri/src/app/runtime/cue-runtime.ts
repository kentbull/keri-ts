import { type Operation } from "npm:effection@^3.6.0";
import type { AgentCue, EndRoleSavedCue } from "../../core/cues.ts";
import type { Deck } from "../../core/deck.ts";
import { Roles } from "../../core/roles.ts";
import { isResponseCue } from "../delivery/respondant.ts";
import type { Hab } from "../identity/habbing.ts";
import type { AgentRuntime } from "./agent-runtime.ts";
import { type DoerPacing, PROTOCOL_PACING } from "./doing.ts";
import { waitOnClock } from "./workflow-contract.ts";

/** What the cue router is given beside the runtime. */
export interface CueOptions {
  /** Explicit signing habitat. */
  hab?: Hab;
  /** Command-owned destination for saved key-state notices. */
  queryCues?: Deck<AgentCue>;
}

/**
 * Use an explicitly selected or sole local habitat; never guess among hosted identities.
 *
 * @param runtime Borrowed composed runtime containing the actual cue consumers.
 * @param hab Explicit signing habitat; omission requires a sole local habitat.
 * @returns Explicit or sole habitat, otherwise null.
 */
function resolveCueHab(runtime: AgentRuntime, hab?: Hab): Hab | null {
  if (hab) return hab;
  const habitats = runtime.hby.habs.values();
  const first = habitats.next();
  return first.done || !habitats.next().done ? null : first.value;
}

/**
 * Hand an accepted mailbox end role to the KEL publisher and the mailbox poller, so both look at its controller on
 * their next tock rather than at their next sweep. Other roles concern neither.
 *
 * @param runtime Borrowed composed runtime containing the publisher and poller.
 * @param cue The committed end-role fact from `Revery`.
 */
function promptForEndRole(runtime: AgentRuntime, cue: EndRoleSavedCue): void {
  if (cue.role !== Roles.mailbox) return;
  runtime.kelPublisher.prompt(cue.cid);
  runtime.mailboxPoller.prompt(cue.cid);
}

/**
 * Hand every cue published so far to its owner, once.
 *
 * - query instructions go to the query sender; a relaying runtime skips one identical to a request already queued
 * - receipts, replays and replies go to the responder, which signs them or waits for their signer
 * - accepted mailbox end roles prompt the KEL publisher and the poller
 * - KRAM refusals go to the change sink
 * - saved key-state notices go to the command's own query Deck, when it gave one
 * - every other cue has no consumer and is dropped
 *
 * Nothing is signed, sent or left on the Deck here. An answer a connected requester claimed was never on it.
 *
 * @param runtime Borrowed composed runtime containing the actual cue consumers.
 * @param options Explicit signer and optional command-owned query cue destination.
 */
export function processCuesOnce(runtime: AgentRuntime, { hab, queryCues }: CueOptions = {}): void {
  // Only the cues present now: one published by this work gets its own pass.
  for (let count = runtime.cues.length; count > 0; count--) {
    const cue = runtime.cues.pull()!;
    if (isResponseCue(cue)) runtime.respondant.owe(cue);
    else if (cue.kin === "kramRefused") runtime.changes?.push({ kind: "kramRefused", id: cue.said, refusal: cue });
    else if (cue.kin === "endRoleSaved") promptForEndRole(runtime, cue);
    else if (cue.kin === "keyStateSaved") queryCues?.append(cue);
    else if (cue.kin === "query") {
      const asker = resolveCueHab(runtime, hab);
      // A relaying host serves many edges asking about the same subjects; one queued request per query suffices.
      if (runtime.relaying) runtime.querying.enqueueCueOnce(cue, asker);
      else runtime.querying.enqueueCue(cue, asker);
    }
  }
}

/**
 * The cue router, the one reader of `runtime.cues` while the workers run. It sleeps on the Deck, whose packets are the
 * cues themselves, and holds nothing between passes.
 *
 * @param runtime Borrowed composed runtime containing the actual cue consumers.
 * @param options Explicit signer and optional command-owned query cue destination.
 */
export function* cueDo(
  runtime: AgentRuntime,
  options: CueOptions = {},
  pacing: Readonly<DoerPacing> = PROTOCOL_PACING,
): Operation<never> {
  while (true) {
    yield* runtime.cues.nonEmpty();
    processCuesOnce(runtime, options);
    yield* waitOnClock(runtime.clock, pacing.tockMs);
  }
}
