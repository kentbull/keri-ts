/** Signing and sending what this host owes others: receipts, witness receipts, replays and replies. */
import type { SerderKERI } from "cesr-ts";
import type { Operation } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { earliest } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { consoleLogger } from "../../core/logger.ts";
import type { WorkPacket } from "../../core/packets.ts";
import type { AcknowledgeRequest, AnswerPart, AnswerRequest } from "../../core/requests.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { isLocalGroupHab } from "../multisig/group-members.ts";
import type { ReplyPacket } from "../queries/query-replies.ts";
import { packetOrDue, PROTOCOL_TOCK_MS } from "../runtime/doing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import type { Poster } from "./forwarding.ts";

/** How long a response waits for its signer: a later receipt or reply is stale, and the peer asks again. */
export const PARKED_RESPONSE_LIMIT_MS = 3_600_000;

/** A request to sign and send something; the packet is the work itself, as nothing stored records it. */
export type ResponseRequest = AcknowledgeRequest | AnswerRequest;

/** What the responder's input Deck carries: requests, and facts that may let a parked response be signed. */
export type ResponderPacket = ResponseRequest | WorkPacket;

/** The receipt this host owes the controller of an event, from its own habitat or from one that is its witness. */
interface ReceiptResponse {
  kind: "receipt" | "witness";
  serder: SerderKERI;
  signer: Hab;
}

/** The answer to one query, from the habitat it asked. */
interface AnswerResponse {
  kind: "answer";
  request: AnswerRequest;
  signer: Hab;
}

/**
 * What one local habitat signs of a request. An acknowledgment can need two habitats, and one that cannot sign yet does not
 * hold up the other. The habitat is chosen once, whatever habitats appear since.
 */
type Response = ReceiptResponse | AnswerResponse;

/** One response waiting for its signer. */
interface ParkedResponse {
  response: Response;
  /** Epoch milliseconds, on the runtime clock, when it first could not be signed. */
  since: number;
}

/** Where a response goes. */
interface Destination {
  dest: string;
  topic: string;
}

/**
 * Shared host-side responder for indirect and witness runtimes.
 *
 * KERIpy correspondence:
 * - the local analogue of `Respondant` (`app/storing.py`) for reply, replay and receipt cues
 * - it makes the messages `Hab.processCuesIter()` makes there; `Poster` delivers them
 *
 * Boundary rule:
 * - this class signs and admits to Poster; it never delivers and never writes provider mailboxes
 * - an answer a connected requester claimed comes here only when that requester did not use it (`oweUnused`)
 *
 * It is a worker over one input Deck, {@link Respondant.work}. A response whose habitat cannot sign waits in the
 * worker, off the Deck, until a fact says that may have changed or {@link PARKED_RESPONSE_LIMIT_MS} passes.
 */
export class Respondant {
  private readonly parked: ParkedResponse[] = [];

  /**
   * Bind borrowed identity, delivery and time without acquiring stores or network lifetimes.
   *
   * @param work The worker's input. Composition makes it first, so a request made before the worker starts is held.
   */
  constructor(
    private readonly hby: Habery,
    private readonly postman: Poster,
    private readonly clock: RuntimeClock,
    readonly work: Deck<ResponderPacket> = new Deck<ResponderPacket>(),
  ) {}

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
      if (packet.kind !== "stream") this.work.append(packet);
    }
  }

  /** Whether a response waits to be signed or sent to Poster. */
  get hasPending(): boolean {
    return this.parked.length > 0 || this.work.toArray().some(isResponseRequest);
  }

  /**
   * Make the messages a connected requester gets on its own connection, in order.
   *
   * An acknowledgment can need two habitats. What one of them cannot sign now is left to the worker, which sends it once
   * it can; what is returned here is not left to the worker too, so no receipt is made twice.
   *
   * @param packet The claimed answer. A `stream` has no messages: only an HTTP response can carry a mailbox stream.
   * @param hab The connection's service habitat, used when the request names no local signer.
   * @throws ValidationError when a message cannot be built.
   */
  answer(packet: ReplyPacket, hab: Hab): Uint8Array[] {
    if (packet.kind === "stream") return [];
    const responses = this.split(packet, hab);
    const ready = responses.filter(canProduce);
    const waiting = responses.filter((response) => !ready.includes(response));
    if (waiting.length > 0) this.work.append(requestFor(packet, waiting));
    return ready.flatMap((response) => [...messagesOf(response)]);
  }

  /**
   * Handle everything given to this worker before now, once.
   *
   * @param hab The host's habitat for responses that name no local signer; null requires a sole local habitat.
   * @returns When the oldest parked response expires, or null with none parked.
   */
  respondOnce(hab: Hab | null = null): number | null {
    this.postman.ensureOpen();
    const requests: ResponseRequest[] = [];
    let retry = false;
    for (let packet = this.work.pull(); packet !== undefined; packet = this.work.pull()) {
      if (isResponseRequest(packet)) requests.push(packet);
      else retry = true;
    }
    // Parked responses are older than anything on the Deck, so they go first.
    const released = retry ? this.parked.splice(0) : [];
    for (const { response, since } of released) this.respond(response, since);
    for (const request of requests) {
      for (const response of this.split(request, hab)) this.respond(response, this.clock.now());
    }
    this.dropExpired();
    return earliest(...this.parked.map(({ since }) => since + PARKED_RESPONSE_LIMIT_MS));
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
  private respond(response: Response, since: number): void {
    const destination = destinationOf(response);
    const isDeliverable = this.isDeliverable(response, destination);
    if (!isDeliverable && !this.isWitnessing(response)) return;
    if (!canProduce(response)) {
      this.parked.push({ response, since });
      return;
    }
    const msgs = produce(response);
    if (!isDeliverable) return;
    // Every message is built before any is admitted, so a replay that fails half way sends nothing.
    const src = response.signer.pre;
    this.postman.sendAll(msgs.map((msg) => ({ src, ...destination, msg })));
  }

  /**
   * What each local habitat signs of `request`, in the order it is sent:
   * - a query's answer is the queried source's (`src`), as KERIpy's `Respondant` picks it by `habByPre(src)`
   * - a receipt is the host's own; a witness receipt is a listed witness's, the host's own habitat when it is one
   * - when the habitat named is not local, the host's signs; without one, the sole local habitat
   *
   * A part nobody can be chosen for is left out: with several local habitats the runtime must not guess.
   */
  private split(request: ResponseRequest, hab: Hab | null): Response[] {
    const own = hab ?? soleHab(this.hby);
    if (request.kind === "answer") {
      const signer = (request.src ? this.hby.habs.get(request.src) : undefined) ?? own;
      return signer ? [{ kind: "answer", request, signer }] : [];
    }
    const { serder, receipt, witness } = request;
    const responses: Response[] = [];
    if (receipt && own) responses.push({ kind: "receipt", serder, signer: own });
    const signer = witness === null ? null : this.witnessFor(serder, witness, own);
    if (signer) responses.push({ kind: "witness", serder, signer });
    return responses;
  }

  /** The habitat that witnesses `serder`: the host's own when the event lists it, else the local witness named. */
  private witnessFor(serder: SerderKERI, witness: string, own: Hab | null): Hab | null {
    const isListed = own !== null && this.isWitness(serder, own);
    return isListed ? own : this.hby.habs.get(witness) ?? own;
  }

  /** Whether the accepted event `serder` lists `hab` as witness. */
  private isWitness(serder: SerderKERI, hab: Hab): boolean {
    return this.hby.db.acceptedEventWitnesses(serder)?.includes(hab.pre) ?? false;
  }

  /**
   * Whether `response` has somewhere to go. A receipt goes to the controller of the event it receipts, so it has nowhere
   * to go when that controller is a group this runtime is a member of (the group's own event: its members are the
   * Counselor's business) or when the controller has no end role to deliver to. Deciding that here keeps an attempt
   * that could only fail from being made, and logged, for every event of a group.
   */
  private isDeliverable({ kind, signer }: Response, { dest, topic }: Destination): boolean {
    if (kind === "answer") return true;
    const subject = this.hby.habs.get(dest);
    if (subject && isLocalGroupHab(this.hby, subject)) return false;
    return this.postman.canReach(signer.pre, dest, topic);
  }

  /** Whether signing `response` stores a witness's own signature, which `GET /receipts` serves even if nothing is sent. */
  private isWitnessing(response: Response): boolean {
    return response.kind !== "answer" && this.isWitness(response.serder, response.signer);
  }

  private dropExpired(): void {
    const now = this.clock.now();
    for (let index = this.parked.length - 1; index >= 0; index--) {
      const { response, since } = this.parked[index];
      if (now - since < PARKED_RESPONSE_LIMIT_MS) continue;
      this.parked.splice(index, 1);
      consoleLogger.warn(`Dropping ${nameOf(response)}: its signer was not held in time.`);
    }
  }
}

/** Whether `packet` is work for the responder rather than news for it. */
function isResponseRequest(packet: ResponderPacket): packet is ResponseRequest {
  return packet.kind === "acknowledge" || packet.kind === "answer";
}

/**
 * What is left of `request` when only `waiting`, some or all of what it was split into, is still owed. An answer has one
 * signer, so it is owed whole.
 */
function requestFor(request: ResponseRequest, waiting: readonly Response[]): ResponseRequest {
  if (request.kind === "answer") return request;
  const isReceiptOwed = waiting.some(({ kind }) => kind === "receipt");
  const isWitnessReceiptOwed = waiting.some(({ kind }) => kind === "witness");
  return { ...request, receipt: isReceiptOwed, witness: isWitnessReceiptOwed ? request.witness : null };
}

/** Whether the habitat can make the messages now; a replay carries already signed ones. */
function canProduce(response: Response): boolean {
  const isSigned = response.kind === "answer" && response.request.parts.every(({ form }) => form === "messages");
  return isSigned || response.signer.canSign();
}

/** The signed messages of one response, in order. */
function* messagesOf(response: Response): Generator<Uint8Array> {
  switch (response.kind) {
    case "receipt":
      yield response.signer.receipt(response.serder);
      return;
    case "witness":
      yield response.signer.witness(response.serder);
      return;
    case "answer":
      for (const part of response.request.parts) yield* messagesOfPart(part, response.signer);
  }
}

/** The messages of one part of an answer, signed by the attester where they are not signed yet. */
function* messagesOfPart(part: AnswerPart, signer: Hab): Generator<Uint8Array> {
  switch (part.form) {
    case "messages":
      yield* part.msgs;
      return;
    case "reply":
      yield signer.endorse(part.serder);
      return;
    case "state":
      yield signer.reply(`${part.route}/${signer.pre}`, part.data.asDict());
  }
}

/** Build the messages; one that cannot be built costs only this response, not the worker. */
function produce(response: Response): Uint8Array[] {
  try {
    return [...messagesOf(response)];
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    consoleLogger.warn(`Dropping ${nameOf(response)} that cannot be built: ${error.message}`);
    return [];
  }
}

/** A response's name in the log. */
function nameOf(response: Response): string {
  if (response.kind === "answer") return `the answer to query ${response.request.query}`;
  return `the ${response.kind === "witness" ? "witness receipt" : "receipt"} for ${response.serder.said}`;
}

/** Whom a response goes to, and on which mailbox topic: the asker, or the controller of the receipted event. */
function destinationOf(response: Response): Destination {
  if (response.kind !== "answer") return { dest: response.serder.pre!, topic: "/receipt" };
  const { dest, topic } = response.request;
  return { dest, topic };
}

/** The only local habitat, or null for none or several. */
function soleHab(hby: Habery): Hab | null {
  const habitats = hby.habs.values();
  const first = habitats.next();
  return first.done || !habitats.next().done ? null : first.value;
}
