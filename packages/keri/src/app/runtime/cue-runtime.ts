import { type Operation } from "npm:effection@^3.6.0";
import type { AgentCue, EndRoleSavedCue } from "../../core/cues.ts";
import type { Deck } from "../../core/deck.ts";
import { earliest } from "../../core/due.ts";
import { consoleLogger } from "../../core/logger.ts";
import type { Fact, PacketPort } from "../../core/packets.ts";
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
 * A responder cue whose signing habitat cannot sign yet moves to the tail, where {@link cueDo} parks it on its next
 * pass; the cues behind it still go now.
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
  routeCues(runtime, options, false);
}

/**
 * Route the cues present now.
 *
 * @param park Only the worker parks a cue that cannot be signed yet: it alone hears that a signer was held. For
 * another caller such a cue stays on the Deck.
 */
function routeCues(runtime: AgentRuntime, { hab, queryCues }: CueOptions, park: boolean): void {
  const interpreter = resolveCueHab(runtime, hab);
  let count = runtime.cues.length;
  for (let index = 0; index < count; index++) {
    const cue = runtime.cues.peekHead();
    if (!cue) break;
    if (cue.kin === "routerSignable") {
      runtime.cues.pull();
      // Parked cues are older than anything on the Deck, so they go first.
      const released = runtime.parkedCues.release();
      count += released.length;
      for (const waiting of released.reverse()) runtime.cues.prepend(waiting);
      continue;
    }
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
    } else {
      // A cue that waited keeps the habitat first chosen for it, whatever habitats appeared since.
      const signer = runtime.parkedCues.signer(cue) ?? interpreter;
      if (signer) {
        const outcome = runtime.respondant.enqueueCue(signer, runtime.cues, hab);
        if (outcome === "taken") continue;
        if (outcome === "unsignable") {
          const unsignable = runtime.cues.pull()!;
          runtime.parkedCues.remember(unsignable, signer);
          // `count` bounds this pass, so a cue moved to the tail is not met again in it.
          if (park) runtime.parkedCues.park(unsignable, runtime.clock.now());
          else runtime.cues.append(unsignable);
          continue;
        }
      }
    }
    runtime.cues.pull();
    if (cue.kin === "keyStateSaved") queryCues?.append(cue);
  }
}

/**
 * Continuous cue worker; network output belongs to the concrete query and reply workers.
 *
 * It sleeps on the cue Deck, whose packets are the cues themselves. A cue whose habitat cannot sign waits in
 * `runtime.parkedCues` until a `routerSignable` packet or {@link PARKED_CUE_LIMIT_MS}, which is its only timer.
 * It tries the parked cues again when it starts: a signer held while no worker ran sent its packet to nobody.
 *
 * @param runtime Borrowed composed runtime containing the actual cue consumers.
 * @param options Explicit signer and optional command-owned query cue destination.
 */
export function* cueDo(
  runtime: AgentRuntime,
  options: CueOptions = {},
  pacing: Readonly<DoerPacing> = PROTOCOL_PACING,
): Operation<never> {
  let dueAt: number | null = null;
  const holdsParkedCues = runtime.parkedCues.dueAt !== null;
  if (holdsParkedCues) runtime.cues.append({ kin: "routerSignable" });
  while (true) {
    yield* packetOrDue(runtime.clock, [runtime.cues], dueAt);
    routeCues(runtime, options, true);
    runtime.parkedCues.expire(runtime.clock.now());
    dueAt = runtime.parkedCues.dueAt;
    yield* waitOnClock(runtime.clock, pacing.tockMs);
  }
}

/** Turns a fact that can make a habitat able to sign into the router's own packet; composition wires facts to it. */
export class CueSignablePort implements PacketPort<Fact> {
  constructor(private readonly cues: Deck<AgentCue>) {}

  append(_fact: Fact): number {
    return this.cues.append({ kin: "routerSignable" });
  }
}

/** One cue waiting for its signer. */
interface ParkedCue {
  cue: AgentCue;
  /** Epoch milliseconds, on the runtime clock, when it first could not be signed. */
  since: number;
}

/**
 * The cues that cannot be signed yet, held off the router's Deck.
 *
 * A cue keeps its first parking time and first chosen habitat however often it is released and parked again.
 */
export class ParkedCues {
  private readonly waiting: ParkedCue[] = [];
  private readonly firstSince = new WeakMap<AgentCue, number>();
  private readonly signers = new WeakMap<AgentCue, Hab>();

  /** Keep the habitat first chosen to sign `cue`, for whoever tries it next. */
  remember(cue: AgentCue, signer: Hab): void {
    if (!this.signers.has(cue)) this.signers.set(cue, signer);
  }

  park(cue: AgentCue, now: number): void {
    const since = this.firstSince.get(cue) ?? now;
    this.firstSince.set(cue, since);
    this.waiting.push({ cue, since });
  }

  /** The habitat remembered for this cue, if one was. */
  signer(cue: AgentCue): Hab | undefined {
    return this.signers.get(cue);
  }

  /** Take every waiting cue, oldest first, to be tried again. */
  release(): AgentCue[] {
    return this.waiting.splice(0).map((parked) => parked.cue);
  }

  /** Drop the cues that have waited {@link PARKED_CUE_LIMIT_MS}. */
  expire(now: number): void {
    for (let index = this.waiting.length - 1; index >= 0; index--) {
      const { cue, since } = this.waiting[index];
      if (now - since < PARKED_CUE_LIMIT_MS) continue;
      this.waiting.splice(index, 1);
      consoleLogger.warn(`Dropping a ${cue.kin} cue: its signer was not held in time.`);
    }
  }

  /** When the oldest waiting cue reaches its limit, or null with none waiting. */
  get dueAt(): number | null {
    return earliest(...this.waiting.map((parked) => parked.since + PARKED_CUE_LIMIT_MS));
  }
}
