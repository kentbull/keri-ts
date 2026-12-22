import { type Operation } from "npm:effection@^3.6.0";
import type { AgentCue, EndRoleSavedCue } from "../../core/cues.ts";
import type { Deck } from "../../core/deck.ts";
import { consoleLogger } from "../../core/logger.ts";
import { Roles } from "../../core/roles.ts";
import type { Hab } from "../identity/habbing.ts";
import type { AgentRuntime } from "./agent-runtime.ts";
import { type DoerPacing, packetOrDue, PROTOCOL_PACING } from "./doing.ts";
import { waitOnClock } from "./workflow-contract.ts";

/** How long a cue waits for its signer: a later receipt or reply is stale, and the peer asks again. */
export const PARKED_CUE_LIMIT_MS = 3_600_000;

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
export function promptForEndRole(runtime: AgentRuntime, cue: EndRoleSavedCue): void {
  if (cue.role !== Roles.mailbox) return;
  runtime.kelPublisher.prompt(cue.cid);
  runtime.mailboxPoller.prompt(cue.cid);
}

/**
 * Route one initial cue batch to its concrete owners before removing source records.
 *
 * Transfer query instructions to the sender (a relaying runtime skips one identical to a request already queued),
 * stream cues to mailbox correlation,
 * accepted mailbox end roles to the KEL publisher and poller, and produced responder
 * messages to Poster. No network delivery runs inline.
 * A responder cue whose signing habitat cannot sign yet moves to the tail, where
 * {@link cueDo} parks it on its next pass; the cues behind it still go now.
 * Saved key-state facts transfer once to the command's optional query Deck;
 * its noticer never competes with this worker over the runtime source Deck.
 * Admission and source removal run synchronously within this finite batch.
 *
 * @param runtime Borrowed composed runtime containing the actual cue consumers.
 * @param options Explicit signer and optional command-owned query cue destination.
 * Without a query destination, saved notices retain the ordinary unhandled-cue behavior.
 */
export function* processCuesOnce(
  runtime: AgentRuntime,
  options: CueOptions = {},
): Operation<void> {
  yield* routeCues(runtime, options, null);
}

/**
 * {@link processCuesOnce}, moving cues that cannot be signed yet into `parked`; with null they go to the Deck's tail.
 */
function* routeCues(
  runtime: AgentRuntime,
  { hab, queryCues }: CueOptions,
  parked: AgentCue[] | null,
): Operation<void> {
  const interpreter = resolveCueHab(runtime, hab);
  const count = runtime.cues.length;
  for (let index = 0; index < count; index++) {
    const cue = runtime.cues.peekHead();
    if (!cue) break;
    if (cue.kin === "kramRefused") {
      // Pulled first: a faulty sink must not wedge the head of the Deck.
      runtime.cues.pull();
      runtime.changes?.push({ kind: "kramRefused", id: cue.said, refusal: cue });
      continue;
    }
    if (cue.kin === "endRoleSaved") {
      runtime.cues.pull();
      promptForEndRole(runtime, cue);
      continue;
    }
    if (cue.kin === "query") {
      // A relaying host serves many edges asking about the same subjects; one queued request per query suffices.
      if (runtime.relaying) runtime.querying.enqueueCueOnce(cue, interpreter);
      else runtime.querying.enqueueCue(cue, interpreter);
    } else if (cue.kin === "stream") {
      runtime.mailboxDirector.retainQueryCue(cue);
    } else if (interpreter) {
      const outcome = runtime.respondant.enqueueCue(interpreter, runtime.cues, hab);
      if (outcome === "taken") continue;
      if (outcome === "unsignable") {
        const unsignable = runtime.cues.pull()!;
        // Without a parking list it is kept behind the cues that can go now; `count` bounds this pass.
        if (parked) parked.push(unsignable);
        else runtime.cues.append(unsignable);
        continue;
      }
    }
    runtime.cues.pull();
    if (cue.kin === "keyStateSaved") queryCues?.append(cue);
  }
}

/**
 * Continuous cue worker; network output belongs to the concrete query and reply workers.
 *
 * A cue whose habitat cannot sign is parked here, off the Deck, until a signer is held or
 * {@link PARKED_CUE_LIMIT_MS} passes. A packet on `runtime.cueWake` says a signer was held or key state was
 * accepted, either of which can make a habitat able to sign.
 *
 * @param runtime Borrowed composed runtime containing the actual cue consumers.
 * @param options Explicit signer and optional command-owned query cue destination.
 */
export function* cueDo(
  runtime: AgentRuntime,
  options: CueOptions = {},
  pacing: Readonly<DoerPacing> = PROTOCOL_PACING,
): Operation<never> {
  const wake = runtime.cueWake;
  const parked: AgentCue[] = [];
  const parkedAt = new WeakMap<AgentCue, number>();
  let dueAt: number | null = null;
  while (true) {
    yield* packetOrDue(runtime.clock, [runtime.cues, wake], dueAt);
    if (!wake.empty) {
      wake.clear();
      // Parked cues are older than anything on the Deck, so they go first.
      while (parked.length) runtime.cues.prepend(parked.pop()!);
    }
    yield* routeCues(runtime, options, parked);
    const now = runtime.clock.now();
    for (const cue of parked) if (!parkedAt.has(cue)) parkedAt.set(cue, now);
    // The oldest is first: retried cues go back ahead of newer ones and park again in the same order.
    while (parked.length && now - parkedAt.get(parked[0])! >= PARKED_CUE_LIMIT_MS) {
      consoleLogger.warn(`Dropping a ${parked.shift()!.kin} cue: its signer was not held in time.`);
    }
    dueAt = parked.length ? parkedAt.get(parked[0])! + PARKED_CUE_LIMIT_MS : null;
    yield* waitOnClock(runtime.clock, pacing.tockMs);
  }
}
