/** Signing and sending what this host owes others: receipts, witness receipts, replays and replies. */
import type { Operation } from "npm:effection@^3.6.0";
import type { AgentCue, ReceiptCue, ReplayCue, ReplyCue, WitnessCue } from "../../core/cues.ts";
import { Deck } from "../../core/deck.ts";
import { earliest } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { consoleLogger } from "../../core/logger.ts";
import type { WorkPacket } from "../../core/packets.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { isLocalGroupHab } from "../multisig/group-members.ts";
import type { ReplyPacket } from "../queries/query-replies.ts";
import { packetOrDue, PROTOCOL_TOCK_MS } from "../runtime/doing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import type { Poster } from "./forwarding.ts";

/** How long a response waits for its signer: a later receipt or reply is stale, and the peer asks again. */
export const PARKED_RESPONSE_LIMIT_MS = 3_600_000;

/** A cue that asks this host to sign and send something. */
export type ResponseCue = ReceiptCue | WitnessCue | ReplayCue | ReplyCue;

/** A response this host owes; the packet is the work itself, as nothing stored records it. */
export interface OwedResponse {
  kind: "owed";
  cue: ResponseCue;
}

/** What the responder's input Deck carries: owed responses, and facts that may let a parked one be signed. */
export type ResponderPacket = OwedResponse | WorkPacket;

/** One response waiting for its signer. */
interface ParkedResponse {
  cue: ResponseCue;
  /** The habitat first chosen for it, whatever habitats appear since. */
  signer: Hab;
  /** Epoch milliseconds, on the runtime clock, when it first could not be signed. */
  since: number;
}

/** Whether `cue` is for the responder to act on. */
export function isResponseCue(cue: AgentCue): cue is ResponseCue {
  return cue.kin === "receipt" || cue.kin === "witness" || cue.kin === "replay" || cue.kin === "reply";
}

/**
 * Shared host-side responder for indirect and witness runtimes.
 *
 * KERIpy correspondence:
 * - the local analogue of `Respondant` (`app/storing.py`) for reply, replay and receipt cues
 * - `Hab.processCuesIter()` makes the messages; `Poster` delivers them
 *
 * Boundary rule:
 * - this class signs and admits to Poster; it never delivers and never writes provider mailboxes
 * - an answer a connected requester claimed comes here only when that requester did not use it (`oweUnused`)
 *
 * It is a worker over one input Deck, {@link Respondant.work}. A response whose habitat cannot sign waits in the
 * worker, off the Deck, until a fact says that may have changed or {@link PARKED_RESPONSE_LIMIT_MS} passes.
 */
export class Respondant {
  /** The worker's input. A response appended before the worker starts is sent when it does. */
  readonly work = new Deck<ResponderPacket>();
  private readonly parked: ParkedResponse[] = [];

  /** Bind borrowed identity, delivery and time without acquiring stores or network lifetimes. */
  constructor(
    private readonly hby: Habery,
    private readonly postman: Poster,
    private readonly clock: RuntimeClock,
  ) {}

  /** Give the worker a response this host owes. */
  owe(cue: ResponseCue): void {
    this.work.append({ kind: "owed", cue });
  }

  /**
   * Take over the answers a requester claimed and did not use.
   *
   * A claim takes an answer from this worker before anyone knows whether the claimant may have it, or lives to read it.
   * The requester, the Deck's only reader, calls this once its claim is closed, so no answer is lost with its Deck. When
   * another requester with the same key used the answer, its peer gets a second copy.
   *
   * @param reply The requester's own reply Deck; left empty.
   */
  oweUnused(reply: Deck<ReplyPacket>): void {
    for (let packet = reply.pull(); packet !== undefined; packet = reply.pull()) {
      for (const cue of packet.cues) {
        if (isResponseCue(cue)) this.owe(cue);
      }
    }
  }

  /** Whether a response waits to be signed or sent to Poster. */
  get hasPending(): boolean {
    return this.parked.length > 0 || this.work.toArray().some((packet) => packet.kind === "owed");
  }

  /**
   * Make the messages a connected requester gets on its own connection, in order.
   *
   * A response whose habitat cannot sign now is left to the worker instead, which sends it once it can.
   *
   * @param cues The claimed answer. A `stream` cue has no messages: only an HTTP response can carry a mailbox stream.
   * @param hab The connection's service habitat, used when the cue names no local signer.
   * @throws ValidationError when a message cannot be built.
   */
  answer(cues: readonly AgentCue[], hab: Hab): Uint8Array[] {
    const msgs: Uint8Array[] = [];
    for (const cue of cues) {
      if (!isResponseCue(cue)) continue;
      const signer = this.signerFor(cue, hab) ?? hab;
      if (canProduce(cue, signer)) msgs.push(...signer.processCuesIter([cue]));
      else this.owe(cue);
    }
    return msgs;
  }

  /**
   * Handle everything given to this worker before now, once.
   *
   * @param hab The host's habitat for responses that name no local signer; null requires a sole local habitat.
   * @returns When the oldest parked response expires, or null with none parked.
   */
  respondOnce(hab: Hab | null = null): number | null {
    this.postman.ensureOpen();
    const owed: ResponseCue[] = [];
    let retry = false;
    for (let packet = this.work.pull(); packet !== undefined; packet = this.work.pull()) {
      if (packet.kind === "owed") owed.push(packet.cue);
      else retry = true;
    }
    // Parked responses are older than anything on the Deck, so they go first.
    const released = retry ? this.parked.splice(0) : [];
    for (const { cue, signer, since } of released) this.respond(cue, signer, since);
    for (const cue of owed) {
      const signer = this.signerFor(cue, hab);
      if (signer) this.respond(cue, signer, this.clock.now());
    }
    this.dropExpired();
    return earliest(...this.parked.map((response) => response.since + PARKED_RESPONSE_LIMIT_MS));
  }

  /**
   * The responder worker, run once by composition.
   *
   * With nothing parked it arms no timer. A `started` packet of its own tries what an earlier run left parked: a signer
   * held while no worker ran sent its fact to nobody.
   */
  *respondDo(hab: Hab | null = null, tockMs: number = PROTOCOL_TOCK_MS): Operation<never> {
    this.work.append({ kind: "started" });
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(this.clock, [this.work], dueAt);
      dueAt = this.respondOnce(hab);
      yield* waitOnClock(this.clock, tockMs);
    }
  }

  /** Sign one response and admit it to Poster, or park it until its habitat can sign. */
  private respond(cue: ResponseCue, signer: Hab, since: number): void {
    const dest = recipientOf(cue);
    if (!dest) return;
    const topic = topicOf(cue);
    const deliverable = this.isDeliverable(cue, signer, dest, topic);
    if (!deliverable && !this.isWitnessing(cue, signer)) return;
    if (!canProduce(cue, signer)) {
      this.parked.push({ cue, signer, since });
      return;
    }
    const msgs = this.produce(cue, signer);
    if (!deliverable) return;
    // Every message is built before any is admitted, so a replay that fails half way sends nothing.
    this.postman.sendAll(msgs.map((msg) => ({ src: signer.pre, dest, topic, msg, replies: true })));
  }

  /** Build the messages; one that cannot be built costs only this response, not the worker. */
  private produce(cue: ResponseCue, signer: Hab): Uint8Array[] {
    try {
      return [...signer.processCuesIter([cue])];
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      consoleLogger.warn(`Dropping a ${cue.kin} response that cannot be built: ${error.message}`);
      return [];
    }
  }

  /**
   * The local habitat that signs and sends `cue`:
   * - a query's answer is the queried source's (`src`), as KERIpy's `Respondant` picks it by `habByPre(src)`
   * - a witness receipt is a listed witness's: the host's own habitat when it is one, else another local one
   * - otherwise, or when that habitat is not local, the host's; without one, the sole local habitat
   *
   * Null when several habitats are local and nothing says which: the runtime must not guess.
   */
  private signerFor(cue: ResponseCue, hab: Hab | null): Hab | null {
    const fallback = hab ?? soleHab(this.hby);
    if (cue.kin === "receipt") return fallback;
    if (cue.kin === "witness") {
      const witnesses = this.hby.db.acceptedEventWitnesses(cue.serder) ?? [];
      const isListed = fallback !== null && witnesses.includes(fallback.pre);
      if (isListed) return fallback;
      const local = witnesses.find((pre) => this.hby.habs.has(pre));
      return local ? this.hby.habs.get(local)! : fallback;
    }
    return (cue.src ? this.hby.habs.get(cue.src) : undefined) ?? fallback;
  }

  /**
   * Whether `cue` has somewhere to go. A receipt goes to the controller of the event it receipts, so it has nowhere
   * to go when that controller is a group this runtime is a member of (the group's own event: its members are the
   * Counselor's business) or when the controller has no end role to deliver to. Deciding that here keeps an attempt
   * that could only fail from being made, and logged, for every event of a group.
   */
  private isDeliverable(cue: ResponseCue, signer: Hab, dest: string, topic: string): boolean {
    const isReceipt = cue.kin === "receipt" || cue.kin === "witness";
    if (!isReceipt) return true;
    const subject = this.hby.habs.get(dest);
    if (subject && isLocalGroupHab(this.hby, subject)) return false;
    return this.postman.canReach(signer.pre, dest, topic);
  }

  /** Whether signing `cue` stores a witness's own signature, which `GET /receipts` serves even if nothing is sent. */
  private isWitnessing(cue: ResponseCue, signer: Hab): boolean {
    if (cue.kin !== "receipt" && cue.kin !== "witness") return false;
    return this.hby.db.acceptedEventWitnesses(cue.serder)?.includes(signer.pre) ?? false;
  }

  private dropExpired(): void {
    const now = this.clock.now();
    for (let index = this.parked.length - 1; index >= 0; index--) {
      const { cue, since } = this.parked[index];
      if (now - since < PARKED_RESPONSE_LIMIT_MS) continue;
      this.parked.splice(index, 1);
      consoleLogger.warn(`Dropping a ${cue.kin} response: its signer was not held in time.`);
    }
  }
}

/** Whether `signer` can make the messages now; a replay carries already signed ones. */
function canProduce(cue: ResponseCue, signer: Hab): boolean {
  return cue.kin === "replay" || signer.canSign();
}

/** The mailbox topic a response is sent on. */
function topicOf(cue: ResponseCue): string {
  if (cue.kin === "replay") return "/replay";
  if (cue.kin === "reply") return "/reply";
  return "/receipt";
}

/** Whom a response goes to: the asker, or the controller of the receipted event; null when the cue names nobody. */
function recipientOf(cue: ResponseCue): string | null {
  if (cue.kin === "replay" || cue.kin === "reply") return cue.dest ?? null;
  return cue.serder.pre ?? null;
}

/** The only local habitat, or null for none or several. */
function soleHab(hby: Habery): Hab | null {
  const habitats = hby.habs.values();
  const first = habitats.next();
  return first.done || !habitats.next().done ? null : first.value;
}
