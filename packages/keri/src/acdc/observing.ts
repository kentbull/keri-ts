/** Public v2 registry intake with event-local opening preflight and durable retention. */
import { type BlindState, type BoundState, bytesEqual, Diger, Ilks, ParserError, type SerderACDC } from "cesr-ts";
import type { AgentCue } from "../core/cues.ts";
import type { Deck } from "../core/deck.ts";
import { DatabaseNotOpenError, DatabaseOperationError } from "../core/errors.ts";
import type { Baser } from "../db/basing.ts";
import { type RegistryEventDecision, RegistryEventer } from "./regengine.ts";
import {
  type RegistryEvent,
  type RegistryRefusal,
  type RegistrySourceLocators,
  validateRegistrySourceLocators,
  validateRip,
  validateUpdate,
  vet,
  vetBlind,
} from "./regeventing.ts";
import { publicOpeningAttachment, type RegistryStore } from "./registering.ts";

/** Typed public attachments deliberately carried on this v2 TEL frame only. */
export interface RegistryIntakeEvidence extends RegistrySourceLocators {
  bsqs?: readonly BlindState[];
  bsss?: readonly BoundState[];
}

/** An update may arrive before its issuer can be recovered from the inception body. */
export type RegistryObserverDecision =
  | RegistryEventDecision
  | { kind: "escrow"; reason: "inception"; event: RegistryEvent };

/**
 * Intake of a bare v2 ACDC body from a public stream.
 *
 * `accept` retains the body; `duplicate` means the same body was already retained. A refusal
 * carries the registry verification reason, or `registry` when `rd` names no accepted registry.
 */
export type RegistryCredentialDecision =
  | { kind: "accept"; said: string }
  | { kind: "duplicate"; said: string }
  | { kind: "reject"; reason: RegistryCredentialRefusal; said: string };

/** Why a bare v2 ACDC body was not retained. */
export type RegistryCredentialRefusal = RegistryRefusal["reason"] | "credential";

/**
 * Borrow accepted public KEL state and one registry store without habitats, aliases or handles.
 * Reconstruct the engine's issuer from stored inception after reopen. Intake uses the engine's
 * exact registry-seal and historical witness policy shared with observer vetting. Each accepted
 * event commits independently; a later failure preserves the already accepted prefix.
 * Parsed evidence stays borrowed. Composition supplies this owner to v2 protocol dispatch;
 * no local habitat, alias or application disclosure custody is created by public intake.
 * `cues` receives the issuer KEL `logs` query of each event that first waits for its anchoring KEL event.
 */
export class RegistryObserver {
  constructor(readonly db: Baser, readonly store: RegistryStore, readonly cues: Deck<AgentCue> | null = null) {}

  /** Stage parsed events before inception, otherwise delegate ordinary validation and acceptance. */
  processEvent(serder: SerderACDC, locators: RegistryIntakeEvidence = {}): RegistryObserverDecision {
    const result = serder.ilk === Ilks.rip ? validateRip(serder) : validateUpdate(serder, serder.regid ?? "");
    if (result.kind === "reject") return result;
    const event = result.event;
    const openings = [...locators.bsqs ?? [], ...locators.bsss ?? []], opening = openings[0];
    if (openings.length > 1 || (opening && event.ilk !== Ilks.bup)) return { kind: "reject", reason: "disclosure" };
    if (opening) {
      if (!vetBlind(opening, serder.sad!.b as string)) return { kind: "reject", reason: "disclosure" };
      const old = this.store.opening(event.said), stored = this.store.event(event.said);
      if (
        (old && !bytesEqual(old, publicOpeningAttachment(opening)))
        || (stored && !bytesEqual(stored.raw, serder.raw))
      ) return { kind: "reject", reason: "disclosure" };
    }
    // Unknown registry routing cannot rely on a stored RIP to validate its qualified SAID.
    try {
      if (new Diger({ qb64: event.regid }).qb64 !== event.regid) return { kind: "reject", reason: "registry" };
    } catch (error) {
      if (!(error instanceof ParserError)) throw error;
      return { kind: "reject", reason: "registry" };
    }
    if (event.sn > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "reject", reason: "ordinalRange" };
    let engine = this.engine(event.regid);
    if (engine && !(engine instanceof RegistryEventer)) return engine;
    if (event.ilk === Ilks.rip) {
      if (!event.issuer) return { kind: "reject", reason: "issuer" };
      engine ??= new RegistryEventer(this.db, event.issuer, this.store, event.regid, this.cues);
    }
    if (engine) {
      const decision = engine.processEvent(serder, locators);
      if (decision.kind !== "reject" && opening) this.store.retainOpening(serder, opening);
      return decision;
    }
    if (!validateRegistrySourceLocators(serder, this.db, null, locators)) return { kind: "reject", reason: "anchor" };
    // Issuer/anchor discovery is impossible until RIP arrives; the existing anchor escrow owns this body.
    const baser = this.store.baser;
    if (baser.readonly) throw new DatabaseOperationError("Cannot write readonly registry storage.");
    return baser.transaction(() => {
      this.store.putEvent(serder);
      this.store.escrowMissingAnchor(event.regid, Number(event.sn), event.said);
      if (opening) this.store.retainOpening(serder, opening);
      return { kind: "escrow", reason: "inception", event } as const;
    });
  }

  /**
   * Retain a bare v2 ACDC that its registry's accepted public head discloses.
   *
   * The body is kept only when the head of its `rd` registry is a `bup` with a retained public
   * opening whose `td` is this ACDC, the whole accepted TEL vets against the KEL, and the
   * binding is mutual (`acdc.i` is the registry issuer and `acdc.rd` the registry). The `ts`
   * state is not judged here: that is the reader's policy. There is no escrow: a public stream
   * carries the TEL before the body, and a body that arrives first is refused, not held.
   */
  processAcdc(acdc: SerderACDC): RegistryCredentialDecision {
    const said = acdc.said ?? "";
    if (!acdc.verify() || acdc.pvrsn.major < 2) return { kind: "reject", reason: "credential", said };
    const regid = acdc.regid;
    const head = regid ? this.store.headEvent(regid) : null;
    if (!regid || !head) return { kind: "reject", reason: "registry", said };
    const [rip, ...updates] = this.store.acceptedTel(regid);
    const blinder = head.ilk === Ilks.bup ? this.store.publicOpening(head.said!) : null;
    if (!rip || !blinder || blinder.td.nonce !== said) return { kind: "reject", reason: "disclosure", said };
    const verified = vet({ rip, updates, db: this.db, acdc, blinder });
    if (verified.kind !== "verified") return { kind: "reject", reason: verified.reason, said };
    if (verified.state.binding !== "mutual") return { kind: "reject", reason: "binding", said };
    const stored = this.store.credential(said);
    if (stored) {
      if (!bytesEqual(stored.raw, acdc.raw)) throw new Error("Corrupt retained ACDC body.");
      return { kind: "duplicate", said };
    }
    const baser = this.store.baser;
    if (baser.readonly) throw new DatabaseOperationError("Cannot write readonly registry storage.");
    this.store.putCredential(acdc);
    return { kind: "accept", said };
  }

  /** Retry one registry after inception/KEL dependencies arrive; never scan every registry implicitly. */
  processEscrows(regid: string): void {
    const engine = this.engine(regid);
    if (!(engine instanceof RegistryEventer)) return;
    engine.processEscrows();
  }

  /**
   * Retry registries named by durable dependency escrows, including foreign registries after reopen.
   * Finish both table cursors before acceptance writes; local aliases do not determine pending work.
   */
  processAllEscrows(): void {
    const registries = new Set<string>();
    for (const table of [this.store.baser.maes, this.store.baser.ooes]) {
      for (const [keys] of table.getAllItemIter()) registries.add(keys[0]);
    }
    for (const regid of registries) this.processEscrows(regid);
  }

  /** Stored inception is durable issuer identity, including while its anchor is still absent. */
  private engine(regid: string): RegistryEventer | { kind: "reject"; reason: "registry" } | null {
    if (!this.store.baser.opened) throw new DatabaseNotOpenError("Registry observer store is closed.");
    const rip = this.store.event(regid);
    if (!rip) {
      if (this.store.head(regid) || this.store.seqSaider(regid, 0)) {
        throw new Error("Corrupt observer registry inception.");
      }
      return null;
    }
    if (rip.said !== regid) throw new Error("Corrupt observer registry inception.");
    // evts also owns valid BUP bodies; naming one as a registry is remote misuse, not store corruption.
    if (rip.ilk !== Ilks.rip && rip.verify()) return { kind: "reject", reason: "registry" };
    const result = validateRip(rip);
    if (result.kind !== "valid" || result.event.regid !== regid || !result.event.issuer) {
      throw new Error("Corrupt observer registry inception.");
    }
    return new RegistryEventer(this.db, result.event.issuer, this.store, regid, this.cues);
  }
}
