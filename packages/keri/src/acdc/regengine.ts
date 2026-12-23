/** Shared TEL validation, accepted-state publication, anchoring and retry for local and foreign registries. */
import {
  Diger,
  Ilks,
  NumberPrimitive,
  type Saider,
  SerderACDC,
} from "cesr-ts";
import type { Deck } from "../core/deck.ts";
import { DatabaseNotOpenError, DatabaseOperationError, ValidationError } from "../core/errors.ts";
import { consoleLogger } from "../core/logger.ts";
import { type MissingAnchorQuery, missingAnchorQuery, missingAnchorRequest } from "../core/missing-anchor-query.ts";
import { DISCARD_REQUESTS, type RequestPort } from "../core/requests.ts";
import type { Baser } from "../db/basing.ts";
import {
  findRegistryAnchor,
  type RegistryEvent,
  type RegistryEventValidation,
  type RegistrySourceLocators,
  validateRegistrySourceLocators,
  validateRip,
  validateUpdate,
  verifyRegistryAnchor,
} from "./regeventing.ts";
import type { RegistryStore } from "./registering.ts";

/** Expected event outcomes; persistence, corruption and programming failures throw. */
export type RegistryEventDecision =
  | { kind: "accept" | "duplicate"; event: RegistryEvent }
  | {
    kind: "escrow";
    reason: "anchor" | "order";
    event: RegistryEvent;
    /** Present only when this decision first placed the event in the anchor escrow and issuer KEL events are missing. */
    query?: MissingAnchorQuery;
  }
  | { kind: "reject"; reason: "ordinalRange" }
  | Extract<RegistryEventValidation, { kind: "reject" }>;

/**
 * Borrow the issuer's accepted KEL and registry store; no keys or handles are acquired.
 * The local facade and foreign observer share this accepted-state engine.
 * Publication is atomic; binding this instance happens only after successful commit.
 * An event that first enters the anchor escrow publishes one issuer KEL `logs` query to `requests` after that write.
 */
export class RegistryEventer {
  constructor(
    readonly db: Baser,
    readonly issuer: string,
    readonly store: RegistryStore,
    public regk: string | null = null,
    /** Where missing-anchor queries go; dropped for a local issuer, whose own KEL holds every anchor. */
    readonly requests: RequestPort = DISCARD_REQUESTS,
  ) {}

  /** Validated accepted head metadata; local construction may inspect it without duplicating acceptance checks. */
  get acceptedHeadEvent(): RegistryEvent | null {
    return this.regk ? this.acceptedHead(this.regk) : null;
  }
  /** Read the accepted head only after validating its body and ordinal marker. */
  get head(): Saider | null {
    const event = this.acceptedHeadEvent;
    return event ? this.store.head(event.regid) : null;
  }
  /** Accepted TEL ordinal, retaining -1n for a staged but unaccepted inception. */
  get sn(): bigint {
    return this.acceptedHeadEvent?.sn ?? -1n;
  }
  /** Return an accepted inception; a corrupt marker/body pair throws. */
  get regser(): SerderACDC | null {
    return this.regk ? this.acceptedAt(this.regk, 0) : null;
  }

  /** Retry newly visible anchors, then advance the contiguous accepted chain. */
  processEscrows(): void {
    this.processMissingAnchors();
    this.processQueued();
  }

  /** Authenticate a complete explicit source couple or discover one for a stored event. */
  anchorMsg(said: string, number?: NumberPrimitive, diger?: Diger): RegistryEventDecision {
    const serder = this.store.event(said);
    if (!serder) return { kind: "reject", reason: "event" };
    if (serder.said !== said) throw new Error("Corrupt escrowed registry event.");
    const result = this.regk === null || serder.ilk === Ilks.rip
      ? validateRip(serder, this.issuer)
      : validateUpdate(serder, this.regk);
    if (result.kind === "reject") return result;
    const event = result.event;
    if (this.regk !== null && event.regid !== this.regk) return { kind: "reject", reason: "registry" };
    if (event.sn > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "reject", reason: "ordinalRange" };
    const occupied = this.acceptedEvent(event);
    if (occupied?.kind === "reject") return occupied;
    const prior = event.sn > 0n ? this.acceptedAt(event.regid, Number(event.sn) - 1) : null;
    if (prior && prior.said !== event.prior) return { kind: "reject", reason: "prior" };
    if ((number === undefined) !== (diger === undefined)) return { kind: "reject", reason: "anchor" };
    if (number && diger && !verifyRegistryAnchor(event, { db: this.db, issuer: this.issuer, number, diger })) {
      return { kind: "reject", reason: "anchor" };
    }
    // Already accepted TEL history is immutable; explicit claims still verify before duplicate success.
    if (occupied?.kind === "duplicate") return this.processEvent(serder);
    if (number && diger) {
      this.store.putAnchor(said, number, diger);
    } else {
      this.discoverAnchor(event);
    }
    if (!this.store.anchor(said)) return { kind: "reject", reason: "anchor" };
    return this.processEvent(serder);
  }

  /** Advance only the next ordinal, committing one verified winner per transaction. */
  private processQueued(): void {
    if (this.regk === null) return;
    while (true) {
      const head = this.acceptedHead(this.regk);
      if (!head) return;
      const sn = head.sn + 1n;
      if (sn > BigInt(Number.MAX_SAFE_INTEGER)) return;
      const candidates = this.store.baser.ooes.get(this.regk, Number(sn)).map(([said]) => said);
      candidates.sort((a, b) => this.compareAnchors(a, b));
      let advanced = false;
      for (const said of candidates) {
        const event = this.replayCandidate(said, Number(sn));
        if (!event || !this.store.anchor(said)) continue;
        const decision = this.processOne(event.serder);
        if (decision.kind === "accept") {
          advanced = true;
          break;
        }
      }
      if (!advanced) return;
    }
  }

  /** Retry anchor escrow by ordinal, arbitrating siblings before entering normal acceptance. */
  processMissingAnchors(): void {
    if (this.regk === null) return;
    const slots = new Map<number, string[]>();
    // Finish the read cursor before writes.
    for (const [, sn, [said]] of this.store.baser.maes.getTopItemIter(this.regk)) {
      if (!Number.isSafeInteger(sn) || sn < 0) throw new RangeError("Unsafe registry escrow ordinal.");
      const candidates = slots.get(sn) ?? [];
      candidates.push(said);
      slots.set(sn, candidates);
    }
    for (const [sn, saids] of [...slots].sort(([a], [b]) => a - b)) {
      const candidates: RegistryEvent[] = [];
      for (const said of saids) {
        const event = this.replayCandidate(said, sn);
        if (!event) continue;
        this.discoverAnchor(event);
        candidates.push(event);
      }
      candidates.sort((a, b) => this.compareAnchors(a.said, b.said));
      for (const event of candidates) {
        const result = this.settleEvent(event.serder, {});
        if (result.kind === "reject" || result.kind === "duplicate") {
          const removed = this.store.clearEscrows(this.regk, sn, event.said);
          if (removed && result.kind === "reject") {
            consoleLogger.warn("RegistryEventer ejected registry candidate from escrow", {
              family: "registry",
              said: event.said,
              regk: this.regk,
              sn,
              reason: result.reason,
            });
          }
        }
      }
    }
  }

  /**
   * Prune unrecoverable candidates and report completed removals; accepted duplicates stay quiet.
   * @param said Candidate event SAID loaded from the current escrow snapshot.
   * @param sn TEL ordinal under which the candidate was indexed.
   * @returns The validated candidate, or null after obsolete or invalid membership cleanup.
   */
  private replayCandidate(said: string, sn: number): RegistryEvent | null {
    const serder = this.store.event(said);
    if (!serder) {
      if (this.store.clearEscrows(this.regk!, sn, said)) {
        consoleLogger.warn("RegistryEventer ejected registry candidate from escrow", {
          family: "registry",
          said,
          regk: this.regk,
          sn,
          reason: "missingEvent",
        });
      }
      return null;
    }
    if (serder.said !== said) throw new Error("Corrupt escrowed registry event.");
    const result = serder.ilk === Ilks.rip
      ? validateRip(serder, this.issuer)
      : validateUpdate(serder, this.regk!);
    let reason: string | null = result.kind === "reject" ? result.reason : "registryOrOrdinal";
    if (result.kind === "valid") {
      const event = result.event;
      if (event.regid === this.regk && event.sn === BigInt(sn)) {
        const existing = this.acceptedEvent(event);
        const prior = sn > 0 ? this.acceptedAt(event.regid, sn - 1) : null;
        if (!existing && (!prior || prior.said === event.prior)) return event;
        reason = existing?.kind === "duplicate" ? null : existing?.kind === "reject" ? existing.reason : "prior";
      }
    }
    const removed = this.store.clearEscrows(this.regk!, sn, said);
    if (removed && reason !== null) {
      consoleLogger.warn("RegistryEventer ejected registry candidate from escrow", {
        family: "registry",
        said,
        regk: this.regk,
        sn,
        reason,
      });
    }
    return null;
  }

  /** Earliest verified anchor wins; digest then event SAID break ties using code-point order. */
  private compareAnchors(left: string, right: string): number {
    const a = this.store.anchor(left), b = this.store.anchor(right);
    if (a && !b) return -1;
    if (!a && b) return 1;
    if (a && b) {
      if (a[0].num !== b[0].num) return a[0].num < b[0].num ? -1 : 1;
      if (a[1].qb64 !== b[1].qb64) return a[1].qb64 < b[1].qb64 ? -1 : 1;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  }

  /** Accept one parsed event, then advance ready successors without recursive replay. */
  processEvent(serder: SerderACDC, locators: RegistrySourceLocators = {}): RegistryEventDecision {
    const decision = this.settleEvent(serder, locators);
    if (decision.kind === "escrow") {
      this.store.baser.facts.send({ kind: "escrowed", family: decision.reason, id: decision.event.said });
    }
    return decision;
  }

  /**
   * Accept or retain one event, for an arrival and for an escrow retry alike. It does not say that the event is
   * waiting: a retry that says so would wake the worker that retried it.
   */
  private settleEvent(serder: SerderACDC, locators: RegistrySourceLocators): RegistryEventDecision {
    const decision = this.processOne(serder, locators);
    if (decision.kind === "accept") this.processQueued();
    // The escrow row is committed; ask the issuer's KEL holders for what the anchor needs.
    if (decision.kind === "escrow" && decision.query) {
      this.requests.append({ kind: "ask", request: missingAnchorRequest(decision.query) });
    }
    return decision;
  }

  /** Decide and persist one event; callers own subsequent chain progression. */
  private processOne(serder: SerderACDC, locators: RegistrySourceLocators = {}): RegistryEventDecision {
    if (this.regk === null || serder.ilk === Ilks.rip) return this.processInception(serder, locators);
    const result = validateUpdate(serder, this.regk);
    if (result.kind === "reject") return result;
    const event = result.event;
    if (!validateRegistrySourceLocators(serder, this.db, this.issuer, locators)) {
      return { kind: "reject", reason: "anchor" };
    }
    // Preserve protocol precision until the existing ordinal storage seam can represent it.
    if (event.sn > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "reject", reason: "ordinalRange" };
    const prior = this.acceptedAt(event.regid, Number(event.sn) - 1);
    if (prior && prior.said !== event.prior) return { kind: "reject", reason: "prior" };
    const previous = this.acceptedEvent(event);
    if (previous) return previous;
    if (!this.store.baser.opened) throw new DatabaseNotOpenError("Registry acceptance requires an open backing store.");
    if (this.store.baser.readonly) throw new DatabaseOperationError("Cannot write readonly registry storage.");
    const decision = this.store.baser.transaction((): RegistryEventDecision => {
      const prior = this.acceptedAt(event.regid, Number(event.sn) - 1);
      if (prior && prior.said !== event.prior) return { kind: "reject", reason: "prior" };
      const previous = this.acceptedEvent(event);
      if (previous) return previous;
      this.store.putEvent(serder);
      this.discoverAnchor(event);
      if (!this.store.anchor(event.said)) return this.escrowAnchorless(event, locators);
      this.store.baser.maes.rem(event.regid, Number(event.sn), [event.said]);
      if (!prior) {
        this.store.escrowOutOfOrder(event.regid, Number(event.sn), event.said);
        return { kind: "escrow", reason: "order", event };
      }
      const head = this.acceptedHead(event.regid);
      if (head && head.sn >= event.sn) throw new Error("Registry update would downgrade accepted head.");
      this.commit(event);
      return { kind: "accept", event };
    });
    if (decision.kind === "accept") this.sendRegistry(decision.event.regid);
    return decision;
  }

  /** Say that a registry event was accepted. */
  private sendRegistry(regk: string): void {
    this.store.baser.facts.send({ kind: "registry", regk });
  }

  /** Validate, anchor and accept one inception, or retain its body in anchor escrow. */
  private processInception(serder: SerderACDC, locators: RegistrySourceLocators): RegistryEventDecision {
    const result = validateRip(serder, this.issuer);
    if (result.kind === "reject") return result;
    const event = result.event;
    if (!validateRegistrySourceLocators(serder, this.db, this.issuer, locators)) {
      return { kind: "reject", reason: "anchor" };
    }
    if (this.regk !== null && this.regk !== event.regid) return { kind: "reject", reason: "registry" };
    const previous = this.acceptedEvent(event);
    if (previous) {
      if (previous.kind === "duplicate") this.regk = event.regid;
      return previous;
    }
    if (!this.store.baser.opened) throw new DatabaseNotOpenError("Registry acceptance requires an open backing store.");
    if (this.store.baser.readonly) throw new DatabaseOperationError("Cannot write readonly registry storage.");
    const decision = this.store.baser.transaction((): RegistryEventDecision => {
      const previous = this.acceptedEvent(event);
      if (previous) return previous;
      if (this.store.head(event.regid)) throw new Error("Registry head exists without its accepted inception.");
      this.store.putEvent(serder);
      this.discoverAnchor(event);
      if (!this.store.anchor(event.said)) return this.escrowAnchorless(event, locators);
      this.commit(event);
      return { kind: "accept", event };
    });
    if (decision.kind !== "reject") this.regk = event.regid;
    if (decision.kind === "accept") this.sendRegistry(event.regid);
    return decision;
  }

  /**
   * Retain an event whose anchoring issuer KEL event is not accepted yet and decide whether to ask for it.
   *
   * The decision names the missing KEL only when this call put the event into the anchor escrow; retries and repeat
   * arrivals find the row present. A source seal naming this issuer supplies the anchor's sequence number, and the
   * highest one bounds the replay; without one the query names only where the recipient's KEL ends.
   */
  private escrowAnchorless(event: RegistryEvent, locators: RegistrySourceLocators): RegistryEventDecision {
    const added = this.store.escrowMissingAnchor(event.regid, Number(event.sn), event.said);
    const decision = { kind: "escrow", reason: "anchor", event } as const;
    if (!added) return decision;
    const seals = [
      ...(locators.sscs ?? []).map((seal) => seal.s.num),
      ...(locators.ssts ?? []).filter((seal) => seal.i.qb64 === this.issuer).map((seal) => seal.s.num),
    ];
    const anchor = seals.length ? seals.reduce((high, sn) => (sn > high ? sn : high)) : null;
    const accepted = this.db.getKever(this.issuer, { refresh: true })?.sner.num ?? null;
    const query = missingAnchorQuery(this.issuer, accepted, anchor);
    return query ? { ...decision, query } : decision;
  }

  /** Replay is read-only; first acceptance repeats this check under its write transaction. */
  private acceptedEvent(event: RegistryEvent): RegistryEventDecision | null {
    const existing = this.acceptedAt(event.regid, Number(event.sn));
    if (!existing) return null;
    if (existing.said !== event.said) return { kind: "reject", reason: "duplicity" };
    return { kind: "duplicate", event };
  }

  /** Accepted markers require a matching body at the exact ordinal, unlike mere staged bodies. */
  private acceptedAt(regid: string, sn: number): SerderACDC | null {
    const marker = this.store.seqSaider(regid, sn);
    if (!marker) return null;
    const body = this.store.event(marker.qb64);
    if (!body) throw new Error("Corrupt accepted registry event.");
    const result = body.ilk === Ilks.rip
      ? validateRip(body, this.issuer)
      : validateUpdate(body, regid);
    if (
      result?.kind !== "valid" || result.event.said !== marker.qb64
      || result.event.sn !== BigInt(sn) || result.event.regid !== regid
    ) {
      throw new Error("Corrupt accepted registry event.");
    }
    return result.event.serder;
  }

  /** An accepted head must identify this registry's body and its matching accepted ordinal. */
  private acceptedHead(regid: string): RegistryEvent | null {
    const marker = this.store.head(regid);
    if (!marker) return null;
    const body = this.store.event(marker.qb64);
    if (!body) throw new Error("Corrupt registry head.");
    const result = body.ilk === Ilks.rip
      ? validateRip(body, this.issuer)
      : validateUpdate(body, regid);
    if (
      result?.kind !== "valid" || result.event.said !== marker.qb64 || result.event.regid !== regid
      || result.event.sn > BigInt(Number.MAX_SAFE_INTEGER)
    ) throw new Error("Corrupt registry head.");
    if (this.acceptedAt(regid, Number(result.event.sn))?.said !== marker.qb64) {
      throw new Error("Corrupt registry head ordinal.");
    }
    return result.event;
  }

  /** Publish one verified winner and remove all siblings from its decided slot atomically. */
  private commit(event: RegistryEvent): void {
    this.store.accept(event.regid, Number(event.sn), event.serder);
    this.store.baser.maes.rem(event.regid, Number(event.sn));
    this.store.baser.ooes.rem(event.regid, Number(event.sn));
  }

  /** Keep a valid first pair; recovery-invalidated pending anchors must rediscover current-branch authority. */
  private discoverAnchor(event: RegistryEvent): void {
    const current = this.store.anchor(event.said);
    if (current) {
      if (
        verifyRegistryAnchor(event, {
          db: this.db,
          issuer: this.issuer,
          number: current[0],
          diger: current[1],
        })
      ) return;
      this.store.baser.ancs.rem(event.said);
    }
    const anchor = findRegistryAnchor(this.db, this.issuer, event.serder);
    if (!anchor) return;
    const number = NumberPrimitive.fromNum(BigInt(anchor[0]));
    const diger = new Diger({ qb64: anchor[1] });
    if (verifyRegistryAnchor(event, { db: this.db, issuer: this.issuer, number, diger })) {
      this.store.putAnchor(event.said, number, diger);
    }
  }
}
