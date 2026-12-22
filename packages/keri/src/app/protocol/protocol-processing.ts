/** Shared protocol mutations and publication, independent of byte-input and network lifetimes. */
import { type CesrFrame, Ilks } from "cesr-ts";
import { call, type Operation } from "npm:effection@^3.6.0";
import type { RegistryObserver } from "../../acdc/observing.ts";
import type { AgentCue, StreamCue } from "../../core/cues.ts";
import { Deck } from "../../core/deck.ts";
import type { KeriDispatchEnvelope } from "../../core/dispatch.ts";
import { earliest } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { Kevery, queryRequester } from "../../core/kel/eventing.ts";
import { consoleLogger } from "../../core/logger.ts";
import type { WorkPacket } from "../../core/packets.ts";
import { BasicReplyRouteHandler, Revery } from "../../core/routing.ts";
import type { Tevery } from "../../vdr/eventing.ts";
import type { Verifier } from "../credentials/verifying.ts";
import { Exchanger } from "../exchanges/exchanging.ts";
import type { Habery } from "../identity/habbing.ts";
import { eventKey, queryKey, QueryReplies } from "../queries/query-replies.ts";
import { relayRefreshCue } from "../queries/relay-refresh.ts";
import { packetOrDue, PROTOCOL_PACING } from "../runtime/doing.ts";
import { type RuntimeClock, systemClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import {
  type AuxiliaryQueryProcessor,
  dispatchEnvelope,
  type DispatchResult,
  envelopeFromFrame,
  hasUnsupportedNests,
  queryEnvelopeFromDispatch,
} from "./parsering.ts";

/**
 * Wait after every escrow pass, as KERIpy's Doist cycle (`tock` 0.03125 s, app/directing.py) paces its `escrowDo`,
 * which runs one full pass per cycle. A pass is never skipped or shortened; this is the time others get between passes.
 */
export const ESCROW_TOCK_MS = 31.25;

/** Protocol choices any input may make for a frame; input owners separately own cancellation and parsing. */
export interface IntakeOptions {
  /** Whether the frame arrived through local witness/controller intake. */
  local?: boolean;
  /** Hosted mailbox endpoint provenance, independent of the signed sender. */
  mailboxAid?: string | null;
  /** Advance durable escrows after capturing this frame's decision and direct replies. */
  escrows?: boolean;
}

/** Intake choices plus `retained`, which only a finite, caller-initiated local import sets. */
export interface DispatchOptions extends IntakeOptions {
  /**
   * The frame is retained history the caller already holds, read back from a store (an exported disclosure stream),
   * not a message arriving now. A v2 `exn`/`xip` then skips KRAM intake: its original stamp is long past the
   * receiver's window by design, and KRAM's replay protection guards live intake, not a local copy of accepted
   * history. Nothing else is relaxed: sender policy still applies, the Exchanger still authenticates every signature
   * against the sender's key state and runs the route's verify, escrows behave as usual, and queries and replies
   * still pass KRAM. The Exchanger keeps the fact (see `ExchangeInput.retained`). Network inputs (HTTP, TCP, mailbox,
   * witness ingress, the Reactor) take {@link IntakeOptions}, which cannot carry it.
   */
  retained?: boolean;
}

/** Exact processed evidence and mailbox authorization captured at the query decision. */
export interface ProtocolDispatchResult extends DispatchResult {
  /** Current request authorization, never inferred solely from a matching reply SAID. */
  mailboxQueryAuthorized: boolean;
}

/**
 * Identify a refusal of one already-extracted message, which must not end its stream.
 *
 * KERIpy's parser resumes after any non-extraction exception. This is deliberately narrower:
 * infrastructure failures, programmer errors and cancellation must still reach the input owner.
 * A dispatch-side ParserError also propagates, because it indicates corrupt local state and
 * skipping would advance a mailbox cursor past a message that was never processed.
 */
function isInvalidMessageError(error: unknown): error is ValidationError {
  return error instanceof ValidationError;
}

/** Why a remote frame whose nested children no consumer owns is refused. */
const NESTED_REFUSAL = "KERI runtime normalization does not yet support nested message trees";

/**
 * Report and describe the refusal of one extracted message, so its input continues with the next frame.
 *
 * @param envelope The refused message's own body and attachments.
 * @param detail Why validation refused it.
 * @returns The `invalidMessage` drop for this envelope.
 */
function invalidMessage(envelope: KeriDispatchEnvelope, detail: string): DispatchResult {
  consoleLogger.warn("Skipping invalid message", {
    said: envelope.serder.said,
    ilk: envelope.serder.ilk,
    route: envelope.serder.route,
    detail,
  });
  return { envelope, decision: { kind: "drop", reason: "invalidMessage", detail } };
}

const EVENT_ILKS: readonly string[] = [Ilks.icp, Ilks.dip, Ilks.rot, Ilks.drt, Ilks.ixn];

/** Say that a mailbox stream was authorized for a query whose requester cannot take one; only an HTTP response can. */
function reportUnclaimedStream(cue: StreamCue): void {
  consoleLogger.warn(`Dropping the mailbox stream for query ${cue.serder.said}: no connected request asked for it.`);
}

/**
 * Dispatch to synchronous semantic owners and publish their committed output.
 *
 * KERIpy supplies parsers with concrete Kevery/Revery/Exchanger owners. Domain
 * writers decide and commit without suspension; exchange durability and application
 * handlers run in their input's operation. Independent inputs and escrow scans may
 * progress during that I/O. This owner answers claimed requests before application delivery
 * and registers shared semantic routes once; it owns no lock, input queue or transport.
 */
export class ProtocolProcessor {
  /** Input of the escrow worker. */
  readonly work = new Deck<WorkPacket>();

  /**
   * Bind long-lived semantic owners and register their reply routes exactly once.
   *
   * @param kvy Shared KEL owner for semantic reply routes, KRAM policy and escrow recovery.
   * @param rvy Shared reply verifier bound to the same database and private cue flow.
   * @param exc Shared exchange owner with application handlers already configured.
   * @param tvy Borrowed legacy TEL owner, or null without VDR support.
   * @param vry Borrowed credential verifier, or null without that capability.
   * @param registry Borrowed public v2 registry intake and escrow owner, or null.
   * @param protocolCues Private semantic-output Deck; distinct from application cues.
   * @param cues Application output Deck consumed by the composed cue router.
   * @param replies The requests in flight that take their own answer, served before application publication.
   * @param qvy Optional caller-owned auxiliary query receiver; owns its authorization and lifecycle.
   * @param relaying Whether this domain is a relaying host's (the agent side of relay mode): a served sender's query
   *   about a remote subject then also publishes the host's own refresh query cue (see `relayRefreshCue`).
   * @param now The clock an escrow pass run outside {@link ProtocolProcessor.escrowDo} judges deadlines by; a runtime
   *   passes its own, so inline passes and the worker agree.
   * @throws TypeError for inconsistent stores or cue bindings.
   */
  constructor(
    /** Long-lived KEL processor (kvy), used for semantic reply routes and escrow recovery. */
    readonly kvy: Kevery,
    /** Shared reply verifier (rvy), including BADA and registered semantic routes. */
    readonly rvy: Revery,
    /** Shared exchange processor (exc), with the host's configured application handlers. */
    readonly exc: Exchanger,
    /** Legacy transaction-event processor (tvy), explicitly absent without VDR support. */
    readonly tvy: Tevery | null,
    /** Credential verifier (vry), sharing the composed registry store. */
    readonly vry: Verifier | null,
    /** Public v2 registry intake; local alias management remains with Regery. */
    readonly registry: RegistryObserver | null,
    /** Private output from semantic handlers, captured before application publication. */
    private readonly protocolCues: Deck<AgentCue>,
    /** Ordinary application cues; the composed cue router is the consumer. */
    readonly cues: Deck<AgentCue>,
    /** Claims of the requests in flight; each requester reads only the reply Deck it brought. */
    readonly replies: QueryReplies,
    readonly qvy?: AuxiliaryQueryProcessor,
    /** Relaying host: served senders' queries about remote subjects refresh this host's own view of them. */
    readonly relaying: boolean = false,
    private readonly now: () => number = Date.now,
  ) {
    if (
      protocolCues === cues || kvy.cues !== protocolCues || rvy.cues !== protocolCues
      || exc.cues !== protocolCues || kvy.db !== rvy.db || exc.hby.db !== kvy.db || kvy.rvy !== rvy
    ) {
      throw new TypeError("Protocol processors require one store and a distinct shared protocol cue flow");
    }
    new BasicReplyRouteHandler(rvy).registerReplyRoutes(rvy.rtr);
    kvy.registerReplyRoutes(rvy.rtr);
    tvy?.registerReplyRoutes(rvy.rtr);
  }

  /**
   * Construct an input-owned Kevery with identical store, policy and cue bindings; register no routes.
   *
   * @returns A new input-specific Kevery sharing accepted state, policy, Revery and the private cue Deck.
   */
  makeKevery(): Kevery {
    return new Kevery(this.kvy.db, {
      cues: this.protocolCues,
      rvy: this.rvy,
      local: this.kvy.local,
      lax: this.kvy.lax,
      kramer: this.kvy.kramer,
      now: this.kvy.now,
      messagePolicy: { allowList: this.kvy.allowList, denyList: this.kvy.denyList },
    });
  }

  /**
   * Process one frame and publish its committed protocol cues before returning decision data.
   *
   * @param frame Complete hydrated frame whose evidence remains valid for this operation.
   * @param options Local intake policy, hosted mailbox provenance, whether to advance escrows, and whether the frame is
   *   retained history from a finite local import.
   * @param kvy Input-specific Kevery in this domain; defaults to the shared owner.
   * @returns Exact dispatch result and current mailbox authorization at its synchronous query decision.
   *   A message refused by validation after extraction is an `invalidMessage` drop, so the caller
   *   continues with the next frame as KERIpy's parser does.
   * @throws Domain mismatch, infrastructure/handler or cleanup errors propagate; publication still runs in the dispatch finalizer.
   */
  dispatch(
    frame: CesrFrame,
    { local = this.kvy.local, mailboxAid, escrows = false, retained = false }: DispatchOptions = {},
    kvy: Kevery = this.kvy,
  ): Operation<ProtocolDispatchResult> {
    // A short-lived input processor must publish into this owner's private cue flow.
    if (kvy.db !== this.kvy.db || kvy.cues !== this.protocolCues || kvy.rvy !== this.rvy) {
      throw new TypeError("Kevery belongs to another protocol processing domain");
    }
    // deno-lint-ignore no-this-alias -- Generator callbacks have no lexical this.
    const self = this;
    return call(function*() {
      try {
        // Children no consumer owns make the frame one invalid message; its own body and attachments remain evidence.
        const nested = hasUnsupportedNests(frame);
        const envelope = envelopeFromFrame(nested ? { ...frame, nests: [] } : frame, local);
        let result: DispatchResult;
        let invalid = false;
        try {
          result = nested ? invalidMessage(envelope, NESTED_REFUSAL) : yield* dispatchEnvelope(
            envelope,
            self.rvy,
            kvy,
            self.exc,
            self.tvy ?? undefined,
            self.vry ?? undefined,
            mailboxAid,
            self.kvy, // One authoritative v2 sender policy and KRAM intake across all inputs.
            self.registry ?? undefined,
            self.qvy,
            retained,
          );
          invalid = nested;
        } catch (error) {
          if (!isInvalidMessageError(error)) throw error;
          invalid = true;
          result = invalidMessage(envelope, error.message);
        }
        const mailboxQueryAuthorized = !invalid && result.envelope.serder.route === "mbx"
          && kvy.isMailboxQueryAuthorized(queryEnvelopeFromDispatch(result.envelope));
        self.recordWaitingQuery(result);
        // Published with this query's own cues; the cue router hands it to this host's querier.
        const refresh = self.relaying && !invalid ? relayRefreshCue(self.exc.hby, result, mailboxAid ?? null) : null;
        if (refresh) self.protocolCues.push(refresh);
        // Publish this request's answer before optional escrows can suspend or change key state.
        self.publishCues();
        if (escrows) yield* self.advanceEscrows(self.now());
        return { ...result, mailboxQueryAuthorized };
      } finally {
        self.publishCues();
      }
    });
  }

  /**
   * The key to claim the answer to `frame` with, before it is dispatched: a query's answer, or the receipts of an event.
   *
   * @returns Null for a message that has no answer, or whose requester cannot be told.
   */
  requestKey(frame: CesrFrame): string | null {
    const { ilk, said, ked } = frame.body;
    if (!ilk || !said) return null;
    if (ilk === Ilks.qry) {
      const requester = hasUnsupportedNests(frame) ? null : this.requesterOf(envelopeFromFrame(frame));
      return requester === null ? null : queryKey(said, requester);
    }
    const pre = ked?.i;
    return EVENT_ILKS.includes(ilk) && typeof pre === "string" ? eventKey(pre, said) : null;
  }

  /**
   * Who the answer to a query that is not dispatched yet will be addressed to.
   *
   * KRAM accepts a query only as its sender's, in whichever attachment group the sender's signatures came, and rewrites
   * them for dispatch. So for a query KRAM will judge, the sender is the requester and the attachments do not say it yet.
   */
  private requesterOf(envelope: KeriDispatchEnvelope): string | null {
    const { serder } = envelope;
    const kramer = this.kvy.kramer;
    const isJudgedByKram = serder.pvrsn.major >= 2 && kramer !== undefined && !kramer.exempts(serder);
    return isJudgedByKram ? serder.pre : queryRequester(queryEnvelopeFromDispatch(envelope));
  }

  /** Tell the claims that one more copy of a query waits for state, so its sender is answered whether it claimed or not. */
  private recordWaitingQuery({ envelope, decision }: DispatchResult): void {
    const { ilk, said } = envelope.serder;
    if (ilk !== Ilks.qry || decision?.kind !== "escrow" || !said) return;
    const isRepeat = "isRepeat" in decision && decision.isRepeat === true;
    this.replies.recordWaiting(queryKey(said, queryRequester(queryEnvelopeFromDispatch(envelope))), isRepeat);
  }

  /** Answer claimed requests on their own reply Decks, then hand every other cue to the application consumer. */
  private publishCues(): void {
    const published: AgentCue[] = [];
    while (!this.protocolCues.empty) published.push(this.protocolCues.pull()!);
    for (const cue of this.replies.answer(published)) {
      if (cue.kin === "stream") reportUnclaimedStream(cue);
      else this.cues.push(cue);
    }
  }

  /** Advance configured escrow owners; each scan joins its own I/O and handler cleanup. */
  *processEscrowsOnce(nowMs: number = this.now()): Operation<number | null> {
    try {
      return yield* this.advanceEscrows(nowMs);
    } finally {
      this.publishCues();
    }
  }

  /**
   * Retry only KEL/reply dependencies and publish their committed cues.
   *
   * Finite introduction bootstrap needs these synchronous owners, without
   * advancing unrelated exchange, credential or registry application work.
   * Full host escrow processing retains its existing family/publication order.
   */
  processKelReplyEscrowsOnce(nowMs: number = this.now()): number | null {
    try {
      return this.advanceKelReplyEscrows(nowMs);
    } finally {
      this.publishCues();
    }
  }

  /** Shared synchronous KEL/reply retry unit; the invoking composition owns publication. */
  private advanceKelReplyEscrows(nowMs: number): number | null {
    return earliest(this.kvy.processEscrows(nowMs), this.rvy.processEscrowReply(nowMs));
  }

  /** Publish synchronous escrow facts before progressing asynchronous EXN recovery. */
  private *advanceEscrows(nowMs: number): Operation<number | null> {
    const kelReply = this.advanceKelReplyEscrows(nowMs);
    const tel = this.tvy?.processEscrows(nowMs) ?? null;
    const credential = this.vry?.processEscrows(nowMs) ?? null;
    this.registry?.processAllEscrows();
    this.publishCues();
    const exchange = yield* this.exc.processEscrows();
    return earliest(kelReply, tel, credential, exchange);
  }

  /**
   * Retry every escrow when something it waits on is committed, until halted.
   *
   * KERIpy correspondence:
   * - mirrors the dedicated `escrowDo` loop rather than folding escrow
   *   processing into parser ingress
   *
   * A pass runs on a packet, or at the earliest expiry or re-ask time the last pass reported; with neither it sleeps.
   * Composition sends `started` so that rows already stored get a pass. At most one pass runs per `tockMs`.
   */
  *escrowDo(clock: RuntimeClock = systemClock, tockMs: number = PROTOCOL_PACING.tockMs): Operation<never> {
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(clock, [this.work], dueAt);
      this.work.clear();
      dueAt = yield* this.processEscrowsOnce(clock.now());
      yield* waitOnClock(clock, tockMs);
    }
  }

  /** {@link ProtocolProcessor.escrowDo} for KEL and reply escrows alone, for a finite introduction bootstrap. */
  *kelReplyEscrowDo(clock: RuntimeClock = systemClock, tockMs: number = PROTOCOL_PACING.tockMs): Operation<never> {
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(clock, [this.work], dueAt);
      this.work.clear();
      dueAt = this.processKelReplyEscrowsOnce(clock.now());
      yield* waitOnClock(clock, tockMs);
    }
  }
}

/**
 * Compose minimal KEL/reply/exchange intake over an existing Habery; acquire no stores or workers.
 *
 * @param hby Borrowed local habitat collection and accepted-state database.
 * @returns A minimal KEL/reply/exchange processor with no registry owners or running workers.
 */
export function createProtocolProcessor(hby: Habery): ProtocolProcessor {
  const cues = new Deck<AgentCue>(), protocolCues = new Deck<AgentCue>();
  const rvy = new Revery(hby.db, { cues: protocolCues });
  const kvy = new Kevery(hby.db, { cues: protocolCues, rvy });
  const exc = new Exchanger(hby, { cues: protocolCues });
  return new ProtocolProcessor(kvy, rvy, exc, null, null, null, protocolCues, cues, new QueryReplies());
}
