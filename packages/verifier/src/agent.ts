/**
 * Sally-like verifier agent pipeline.
 *
 * Source of truth:
 * - accepted `/ipex/grant` EXNs in `Baser.exns`
 * - embedded credential/TEL/KEL artifacts in `Baser.epath`
 * - saved credentials and TEL state in `Reger`
 *
 * A pass runs when a packet says that evidence was accepted, or at a time the agent holds: the next try of a step that
 * failed, the expiry of a queued row, or the next fetch of a v2 credential's registry state from its observer.
 *
 * A refused webhook, and evidence that did not suffice yet, are tried again after 1 s, doubling to 5 minutes, at a
 * stored time. Each has a window that begins with its first failure, and its last try is at the end of it. A webhook
 * that fails then is kept as a dead letter, and a Grant whose evidence fails then is kept as failed; neither is tried
 * again. An ACDC v2 Grant that is refused for a reason that later evidence cannot change is kept as failed at once.
 *
 * `Notifier` rows are intentionally not consumed here; they remain operator
 * visibility, matching the roadmap contract.
 */

import { Dater, Ilks, Prefixer, SerderACDC, type SerderKERI, type Versionage, Vrsn_1_0 } from "cesr-ts";
import type { Reger } from "keri-ts/db";
import {
  credentialSaidFromGrant,
  Deck,
  type Habery,
  type HttpClient,
  IPEX_GRANT_ROUTE,
  makeNowIso8601,
  nextAfter,
  packetOrDue,
  processCredentialPresentationArtifacts,
  type ProtocolProcessor,
  type RuntimeClock,
  storedGrantArtifacts,
  ValidationError,
  type VcStateRecordShape,
  type WorkPacket,
} from "keri-ts/runtime";
import { type Operation } from "npm:effection@^3.6.0";
import type { AcdcV2Observation, AcdcV2Verifier } from "./acdc-v2.ts";
import type { VerifierCueBaser, VerifierEvidenceReason, VerifierStep } from "./cue-store.ts";
import { validateCredential, type VerifierBusinessValidator, type VerifierPolicyRefusal } from "./policy.ts";
import {
  postWebhook,
  type VerifierWebhookAction,
  type VerifierWebhookBody,
  type VerifierWebhookFailure,
  webhookBody,
} from "./webhook.ts";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** How long after one fetch of a v2 credential's registry state the next one follows, in milliseconds. */
const DEFAULT_OBSERVE_INTERVAL_MS = 1_000;
/** Wait before a failed step is tried again, in milliseconds: the first one, and the one the doubling stops at. */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 5 * 60 * 1_000;
/** How long after its first failure a webhook is tried, when the options do not say. */
const DEFAULT_WEBHOOK_WINDOW_MS = 24 * 60 * 60 * 1_000;
/** How long after its first failure evidence is taken in, when the options do not say: KERIpy's escrow timeout. */
const DEFAULT_EVIDENCE_WINDOW_MS = 60 * 60 * 1_000;
/** Why a revocation webhook of an ACDC v2 Grant could not be tried. */
const UNCONFIRMED_REVOCATION: VerifierWebhookFailure = {
  status: null,
  reason: "The observer does not confirm the revocation now.",
};

/** One webhook that is ready to be sent, and the ready row it is sent from. */
interface WebhookDelivery {
  action: VerifierWebhookAction;
  /** The row's SAID: of the credential, or of the Grant for ACDC v2. */
  said: string;
  /** The row's admission time, as a CESR Dater. */
  admittedAt: string;
  creder: SerderACDC;
  /** SAIDs of the Grants this webhook reports. */
  grants: string[];
  payload: VerifierWebhookBody;
}

/** One Grant whose evidence is awaited. */
interface AwaitedEvidence {
  /** SAID of the Grant. */
  grant: string;
  /** SAID of the credential it presents; null when an ACDC v2 Grant discloses none. */
  credential: string | null;
  /** SAID that its workflow rows are kept by: of the credential, or of the Grant for ACDC v2. */
  row: string;
}

/** One Grant of the older credential format, which always names its credential. */
interface AwaitedCredential extends AwaitedEvidence {
  credential: string;
}

/** A try of one step that just failed, with those that failed before it. */
interface FailedTry {
  step: VerifierStep;
  said: string;
  failures: number;
  reason: string;
  /** ISO-8601 time of the first failed try, where the step's window begins. */
  firstFailedAt: string;
  /** ISO-8601 time of this one. */
  failedAt: string;
}

export interface VerifierAgentProcessResult {
  grantsQueued: number;
  revocationsQueued: number;
  presentationsReady: number;
  revocationsReady: number;
  webhooksSent: number;
  /** Failed tries, the last try of a webhook that is given up included. */
  webhooksFailed: number;
  /** Webhooks given up in this pass, each now a dead letter. */
  webhooksDeadLettered: number;
  /** Grants that ended in this pass because they were refused or their evidence did not verify within its window. */
  evidenceFailed: number;
  /** Grants and credentials refused in this pass; accepted protocol evidence remains valid and saved. */
  rejected: number;
}

/**
 * Verifier business/webhook settings; stores, intake, HTTP, time and validators are explicit dependencies.
 */
export interface VerifierAgentOptions {
  /** Webhook destination selected by the verifier operator. */
  hook: string;
  /** Attachment genus of grant children, independent of legacy EXN framing. */
  gvrsn?: Versionage;
  /** How long a queued row waits for the evidence it lacks, in milliseconds; ready webhooks do not expire. */
  timeoutMs?: number;
  /**
   * How long after its first refusal a webhook is tried, in whole milliseconds; 24 hours when absent. The last try is
   * at the end, and one that fails then is kept as a dead letter.
   */
  webhookWindowMs?: number;
  /**
   * How long after the first failed take-in the evidence of a Grant may still verify, in whole milliseconds; one hour
   * when absent. The Grant ends as failed when it did not.
   */
  evidenceWindowMs?: number;
  /** Require a schema-specific validator before admitting a credential. */
  requireKnownSchemas?: boolean;
  /** Concrete ACDC v2 evidence/current-source owner; omitted keeps the legacy workflow. */
  acdcV2?: AcdcV2Verifier;
  /**
   * How often a v2 credential's registry state is fetched again, in milliseconds; one second when absent. An
   * observer pushes nothing, so this is the one thing the agent does by the clock.
   */
  observeIntervalMs?: number;
}

/** Sally-like verifier processor for one `Habery`/`Reger` runtime. */
export class VerifierAgent {
  /** Borrowed identities and accepted exchange/KEL state. */
  readonly hby: Habery;
  /** Borrowed credential and TEL evidence store used to establish current credential state. */
  readonly reger: Reger;
  /** Verifier workflow store for pending, ready and acknowledged webhook records. */
  readonly cdb: VerifierCueBaser;
  /** Borrowed protocol dispatch and escrow owner; artifact intake owns its own parser and Kevery. */
  readonly protocol: ProtocolProcessor;
  /**
   * The agent's input, read by it alone: composition connects it to the runtime's `applicationWork`. The first packet
   * makes the first pass look at what is stored.
   */
  readonly work: Deck<WorkPacket> = new Deck<WorkPacket>([{ kind: "started" }]);
  /** Borrowed scoped HTTP client used for webhook attempts. */
  readonly http: HttpClient;
  /** Borrowed runtime clock used for webhook timestamps, request limits and expiry. */
  readonly clock: RuntimeClock;
  /** Configured webhook destination, independent of protocol peer routing. */
  readonly hook: string;
  /** Attachment genus used when settling accepted grant artifacts. */
  readonly gvrsn: Versionage;
  /** How long a queued row waits for evidence; elapsed time is measured by the injected clock. */
  readonly timeoutMs: number;
  /** How long after its first failure a webhook is tried. */
  readonly webhookWindowMs: number;
  /** How long after its first failure the evidence of a Grant is taken in. */
  readonly evidenceWindowMs: number;
  /** Schema-specific business checks copied from configuration at construction. */
  readonly validators: Record<string, VerifierBusinessValidator>;
  /** Reject credentials without a configured schema validator when explicitly enabled. */
  readonly requireKnownSchemas: boolean;
  readonly acdcV2?: AcdcV2Verifier;
  readonly observeIntervalMs: number;
  /** v2 Grants whose registry state was fetched at least once. */
  private readonly observed = new Set<string>();
  /** When the next fetch of v2 registry states is due; null while no v2 Grant needs one. */
  private observeAt: number | null = null;
  /** The earliest time this agent holds, from its last pass. */
  private dueAt: number | null = null;

  /**
   * Borrow the configured stores, protocol owner and webhook policy; open no runtime or background worker.
   *
   * @param hby Borrowed local identities and accepted-state stores.
   * @param reger Borrowed credential/TEL evidence store.
   * @param cdb Borrowed durable pending/ready/acknowledged webhook store.
   * @param protocol Borrowed shared processor for grant prerequisites and scheduled escrow advancement.
   * @param http Borrowed HTTP implementation selected by composition.
   * @param clock Borrowed runtime clock for local admission, webhook headers and limits, and expiry.
   * @param validators Schema-SAID-to-business-validator table, shallow-copied at construction.
   * @param options Webhook URL, child genus, expiry window (default ten minutes), retry windows and known-schema policy.
   */
  constructor(
    hby: Habery,
    reger: Reger,
    cdb: VerifierCueBaser,
    protocol: ProtocolProcessor,
    http: HttpClient,
    clock: RuntimeClock,
    validators: Record<string, VerifierBusinessValidator>,
    options: VerifierAgentOptions,
  ) {
    this.hby = hby;
    this.reger = reger;
    this.cdb = cdb;
    this.protocol = protocol;
    this.http = http;
    this.clock = clock;
    this.hook = options.hook;
    this.gvrsn = options.gvrsn ?? Vrsn_1_0;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.webhookWindowMs = options.webhookWindowMs ?? DEFAULT_WEBHOOK_WINDOW_MS;
    this.evidenceWindowMs = options.evidenceWindowMs ?? DEFAULT_EVIDENCE_WINDOW_MS;
    this.validators = { ...validators };
    this.requireKnownSchemas = options.requireKnownSchemas ?? false;
    this.acdcV2 = options.acdcV2;
    this.observeIntervalMs = options.observeIntervalMs ?? DEFAULT_OBSERVE_INTERVAL_MS;
  }

  /**
   * Sleep until there is something to do, then run one pass. The host's workers bring evidence in and run the escrows.
   *
   * @returns What the pass did.
   */
  *nextPass(): Operation<VerifierAgentProcessResult> {
    yield* packetOrDue(this.clock, [this.work], this.dueAt);
    this.work.clear();
    const startedAt = this.clock.now();
    const result = noResult();
    yield* this.scanAcceptedGrants(result);
    yield* this.processAcdcV2Grants(result);
    yield* this.deliver(result);
    this.dueAt = nextAfter(startedAt, this.dueTimes());
    return result;
  }

  /**
   * Settle verified artifacts and deliver queued webhooks within the caller's operation: one whole pass for a host
   * that runs no workers, so it runs the escrows too.
   *
   * @returns Per-pass admission, readiness, webhook and rejection counts; no worker is started.
   */
  *processOnce(): Operation<VerifierAgentProcessResult> {
    const result = noResult();
    // Settle grant evidence before advancing shared protocol dependencies.
    yield* this.scanAcceptedGrants(result);
    yield* this.processAcdcV2Grants(result);
    yield* this.protocol.processEscrowsOnce();
    yield* this.deliver(result);
    return result;
  }

  /**
   * The times this agent holds: failed steps' next tries, of which the last is the end of the window, queued rows'
   * expiries, and the next observer fetch.
   */
  private *dueTimes(): Generator<number> {
    for (const [, dater] of this.cdb.iss.getTopItemIter()) yield this.expiresAt(dater);
    for (const [, dater] of this.cdb.rev.getTopItemIter()) yield this.expiresAt(dater);
    for (const [, { dueAt }] of this.cdb.retries.getTopItemIter()) yield Date.parse(dueAt);
    if (this.observeAt !== null) yield this.observeAt;
  }

  /** Queue revocations of credentials presented here, and send every webhook that is due. */
  private *deliver(result: VerifierAgentProcessResult): Operation<void> {
    result.revocationsQueued += this.scanPersistedRevocations();
    // Project accepted evidence into ready work, then observe real webhook delivery outcomes.
    const presentations = this.processPresentations();
    result.presentationsReady += presentations.ready;
    result.rejected += presentations.rejected;
    result.revocationsReady += this.processRevocations();
    yield* this.processReady("iss", result);
    yield* this.processReady("rev", result);
  }

  /**
   * Settle grant artifacts before queuing their verified credentials for webhook delivery. A Grant whose evidence
   * is incomplete is passed over: the packet for its credential brings the agent back, or the time its evidence is
   * taken in again. One whose evidence failed is not looked at any more.
   */
  private *scanAcceptedGrants(result: VerifierAgentProcessResult): Operation<void> {
    for (const [, grant] of this.hby.db.exns.getTopItemIter()) {
      if (grant.route !== IPEX_GRANT_ROUTE || !grant.said || grant.pvrsn.major === 2) {
        continue;
      }
      const credentialSaid = credentialSaidFromGrant(grant);
      if (!credentialSaid || this.hasEvidenceFailed(grant.said) || this.hasReadyOrSent(credentialSaid)) {
        continue;
      }
      yield* this.takeInEvidence(grant, { grant: grant.said, credential: credentialSaid, row: credentialSaid }, result);
      if (this.hasEvidenceFailed(grant.said)) continue;
      if (this.cdb.iss.get([credentialSaid]) !== null) continue;
      const creder = this.reger.creds.get([credentialSaid]);
      if (!creder) continue;
      const issuer = requireString(creder.issuer, "credential issuer");
      this.cdb.snd.pin([credentialSaid], new Prefixer({ qb64: issuer }));
      this.cdb.iss.pin([credentialSaid], nowDater(this.clock.now()));
      result.grantsQueued += 1;
    }
  }

  /**
   * Give a Grant's artifacts to the protocol processor until its credential is verified or the window ends. What they
   * lack waits in the ordinary escrows, which may drop it sooner than that, so they are taken in again.
   */
  private *takeInEvidence(
    grant: SerderKERI,
    awaited: AwaitedCredential,
    result: VerifierAgentProcessResult,
  ): Operation<void> {
    const isVerified = () => this.reger.saved.get([awaited.credential]) !== null;
    if (!isVerified() && this.isDue("evidence", awaited.grant)) {
      yield* processCredentialPresentationArtifacts(this.protocol, storedGrantArtifacts(this.hby, grant, this.gvrsn));
      if (!isVerified()) this.evidenceLacked(awaited, this.missingEvidence(awaited), result);
    }
    if (isVerified()) this.forgetRetry("evidence", awaited.grant);
  }

  /** What a credential waits for in escrow; what it waited for at the last try when the escrows have dropped it. */
  private missingEvidence({ grant, credential }: AwaitedCredential): VerifierEvidenceReason {
    if (this.reger.mre.get([credential]) !== null) return "missingRegistry";
    if (this.reger.mse.get([credential]) !== null) return "missingSchema";
    if (this.reger.mce.get([credential]) !== null) return "missingChain";
    // Only evidenceLacked writes the rows of this step, with one of these reasons.
    const previous = this.cdb.retries.get(["evidence", grant])?.reason as VerifierEvidenceReason | undefined;
    return previous ?? "notVerified";
  }

  /** Store that the evidence of a Grant did not suffice: it is tried again, or the Grant ends as failed. */
  private evidenceLacked(
    awaited: AwaitedEvidence,
    reason: VerifierEvidenceReason,
    result: VerifierAgentProcessResult,
  ): void {
    const failed = this.failedTry("evidence", awaited.grant, reason);
    if (this.isWindowOver(failed)) this.endGrant(awaited, reason, result);
    else this.postpone(failed);
  }

  /** End the work on a Grant now, and keep why, in one transaction. */
  private endGrant(
    awaited: AwaitedEvidence,
    reason: VerifierEvidenceReason,
    result: VerifierAgentProcessResult,
  ): void {
    const { grant, credential, row } = awaited;
    const { failures, firstFailedAt, failedAt } = this.failedTry("evidence", grant, reason);
    this.cdb.transaction(() => {
      this.cdb.failedEvidence.pin([grant], {
        grant,
        credential,
        reason,
        failures,
        firstFailedAt,
        endedAt: failedAt,
      });
      this.dropPresentation(row);
      this.forgetRetry("evidence", grant);
    });
    result.evidenceFailed += 1;
  }

  /** Whether a Grant was refused or its evidence did not verify within its window, which ends the work on it. */
  private hasEvidenceFailed(grantSaid: string): boolean {
    return this.cdb.failedEvidence.get([grantSaid]) !== null;
  }

  /** ACDC v2 work is keyed by exact Grant, preserving distinct retained partial/full views in the existing tables. */
  private *processAcdcV2Grants(result: VerifierAgentProcessResult): Operation<void> {
    if (!this.acdcV2) return;
    const now = this.clock.now(), isObservationDue = this.observeAt === null || now >= this.observeAt;
    if (isObservationDue) this.observeAt = null;
    for (const [, grant] of this.hby.db.exns.getTopItemIter()) {
      if (grant.route !== IPEX_GRANT_ROUTE || grant.pvrsn.major !== 2 || !grant.said) continue;
      const said = grant.said;
      if (this.cdb.rack.get([said]) || this.hasDeadLetter(said) || this.hasEvidenceFailed(said)) continue;
      // A packet may bring the agent here early: an observer is asked at the interval, for a new Grant, or for a
      // step to be tried again: a webhook, which needs a current observation, or the observation itself.
      if (!isObservationDue && this.observed.has(said) && !this.isRetryDue(said)) continue;
      this.observed.add(said);
      this.observeAt ??= now + this.observeIntervalMs;
      if (!this.hasQueuedOrSent(said)) {
        this.cdb.iss.pin([said], nowDater(this.clock.now()));
        result.grantsQueued++;
      }
      const verification = yield* this.acdcV2.verifyCurrent(said), creder = verification.credential;
      const { kind, observations } = verification,
        awaited = { grant: said, credential: creder?.said ?? null, row: said };
      if (this.cdb.ack.get([said])) {
        // The presentation was delivered. Whatever else its evidence says now, only a revocation is still reported.
        if (kind === "revoked" && creder) yield* this.reportAcdcV2("rev", grant, creder, observations, result);
        else this.revocationUnconfirmed(grant, observations, result);
        continue;
      }
      if (kind === "missing") {
        this.evidenceLacked(awaited, "missingObservation", result);
        continue;
      }
      if (kind !== "issued" || !creder) {
        result.rejected++;
        this.endGrant(awaited, kind === "revoked" ? "revoked" : verification.refusal ?? "noCredential", result);
        continue;
      }
      const refusal = this.policyRefusal(creder);
      if (refusal) {
        result.rejected++;
        // A validator reads the live stores, so evidence that arrives later may satisfy it.
        if (refusal.kind === "policyRefused") this.evidenceLacked(awaited, refusal.kind, result);
        else this.endGrant(awaited, refusal.kind, result);
        continue;
      }
      this.forgetRetry("evidence", said);
      yield* this.reportAcdcV2("iss", grant, creder, observations, result);
    }
  }

  /** Make the webhook of an ACDC v2 Grant ready from a current observation, and send it when it is due. */
  private *reportAcdcV2(
    action: VerifierWebhookAction,
    grant: SerderKERI,
    creder: SerderACDC,
    observations: AcdcV2Observation[],
    result: VerifierAgentProcessResult,
  ): Operation<void> {
    const said = requireString(grant.said, "Grant SAID"), ready = this.readyWebhooks(action);
    const waiting = [...ready.getTopItemIter([said, ""])][0];
    const dater = this.cdb.iss.get([said])
      ?? (waiting ? new Dater({ qb64: waiting[0][1] }) : nowDater(this.clock.now()));
    ready.pin([said, dater.qb64], creder);
    this.cdb.snd.pin([said], new Prefixer({ qb64: creder.issuer! }));
    this.cdb.iss.rem([said]);
    if (action === "iss") result.presentationsReady++;
    else result.revocationsReady++;
    if (!this.isDue(action, said)) return;
    yield* this.post(this.acdcV2Delivery(action, grant, dater.qb64, creder, observations), result);
  }

  /**
   * Count a failed try of a revocation webhook that is due while the observer does not confirm the revocation. The
   * revocation was authenticated before, so what is owed is the delivery, and it ends with the webhook's own window.
   */
  private revocationUnconfirmed(
    grant: SerderKERI,
    observations: AcdcV2Observation[],
    result: VerifierAgentProcessResult,
  ): void {
    const said = requireString(grant.said, "Grant SAID"), waiting = [...this.cdb.revk.getTopItemIter([said, ""])][0];
    if (!waiting || !this.isDue("rev", said)) return;
    const [[, admittedAt], creder] = waiting;
    const delivery = this.acdcV2Delivery("rev", grant, admittedAt, creder, observations);
    this.deliveryFailed(delivery, UNCONFIRMED_REVOCATION, result);
  }

  /** The webhook of one ACDC v2 Grant, which names the Grant, its presenter and what was observed. */
  private acdcV2Delivery(
    action: VerifierWebhookAction,
    grant: SerderKERI,
    admittedAt: string,
    creder: SerderACDC,
    observations: AcdcV2Observation[],
  ): WebhookDelivery {
    const said = requireString(grant.said, "Grant SAID"), payload = webhookBody(creder, action, null);
    payload.data.grant = said;
    payload.data.presenter = grant.pre;
    payload.data.verifier = this.acdcV2!.hab.pre;
    payload.data.observations = observations;
    return { action, said, admittedAt, creder, grants: [said], payload };
  }

  /** Why the operator's policy refuses a credential; null when it does not. */
  private policyRefusal(creder: SerderACDC): VerifierPolicyRefusal | null {
    return validateCredential(creder, this.validators, { hby: this.hby, reger: this.reger }, this.requireKnownSchemas);
  }

  /**
   * Queue the revocations of saved credentials that an accepted IPEX grant presented here.
   *
   * @returns Number of revocations found from accepted persisted evidence.
   */
  private scanPersistedRevocations(): number {
    let queued = 0;
    for (const [keys] of this.reger.saved.getTopItemIter()) {
      const said = keys[0];
      if (!said || this.hasRevocationQueuedOrSent(said)) {
        continue;
      }
      const creder = this.reger.creds.get([said]);
      if (!creder || !this.hasAcceptedGrantForCredential(said)) {
        continue;
      }
      const state = credentialState(this.reger, creder);
      if (!isRevoked(state)) {
        continue;
      }
      if (creder.issuer) {
        this.cdb.snd.pin([said], new Prefixer({ qb64: creder.issuer }));
      }
      this.cdb.rev.pin([said], nowDater(this.clock.now()));
      queued += 1;
    }
    return queued;
  }

  /** Move accepted, unexpired and business-valid credentials into the ready presentation store. */
  private processPresentations(): { ready: number; rejected: number } {
    let ready = 0;
    let rejected = 0;
    for (const [keys, dater] of [...this.cdb.iss.getTopItemIter()]) {
      const said = keys[0];
      if (!said) {
        continue;
      }
      if (this.expired(dater)) {
        this.cdb.iss.rem([said]);
        continue;
      }
      if (this.reger.saved.get([said]) === null) {
        continue;
      }
      const creder = this.reger.creds.get([said]);
      if (!creder) {
        continue;
      }
      const state = credentialState(this.reger, creder);
      if (!state) {
        continue;
      }
      if (isRevoked(state)) {
        this.cdb.iss.rem([said]);
        continue;
      }
      if (this.policyRefusal(creder)) {
        this.cdb.iss.rem([said]);
        rejected += 1;
        continue;
      }
      this.cdb.recv.pin([said, dater.qb64], creder);
      this.cdb.iss.rem([said]);
      ready += 1;
    }
    return { ready, rejected };
  }

  /** Move confirmed revocations into the ready revocation store, retaining unresolved evidence. */
  private processRevocations(): number {
    let ready = 0;
    for (const [keys, dater] of [...this.cdb.rev.getTopItemIter()]) {
      const said = keys[0];
      if (!said) {
        continue;
      }
      if (this.expired(dater)) {
        this.cdb.rev.rem([said]);
        continue;
      }
      const creder = this.reger.creds.get([said]);
      if (!creder) {
        continue;
      }
      const state = credentialState(this.reger, creder);
      if (isRevoked(state)) {
        if (creder.issuer) {
          this.cdb.snd.pin([said], new Prefixer({ qb64: creder.issuer }));
        }
        this.cdb.rev.rem([said]);
        this.cdb.revk.pin([said, dater.qb64], creder);
        ready += 1;
      }
    }
    return ready;
  }

  /**
   * Deliver each ready webhook that is due. A refused one stays ready until its last try, and only while the Grant that
   * presented its credential is held. A credential revoked before its presentation was delivered is not presented.
   */
  private *processReady(action: VerifierWebhookAction, result: VerifierAgentProcessResult): Operation<void> {
    const ready = this.readyWebhooks(action);
    for (const [keys, creder] of [...ready.getTopItemIter()]) {
      const [said, admittedAt] = keys;
      if (said && this.hby.db.exns.get([said])?.pvrsn.major === 2) continue;
      if (!said || !admittedAt) {
        continue;
      }

      if (!this.isDue(action, said)) continue;
      const state = credentialState(this.reger, creder);
      const isOutdated = action === "iss" && isRevoked(state);
      const grants = this.grantsPresenting(said);
      if (isOutdated || grants.length === 0) {
        ready.rem([said, admittedAt]);
        this.forgetRetry(action, said);
        continue;
      }
      const payload = webhookBody(creder, action, action === "rev" ? state : null);
      yield* this.post({ action, said, admittedAt, creder, grants, payload }, result);
    }
  }

  /** The store of webhooks that are ready to be sent. */
  private readyWebhooks(action: VerifierWebhookAction): VerifierCueBaser["recv"] {
    return action === "iss" ? this.cdb.recv : this.cdb.revk;
  }

  /** Whether a step may be tried now: it did not fail yet, or the wait after its last failure is over. */
  private isDue(step: VerifierStep, said: string): boolean {
    const retry = this.cdb.retries.get([step, said]);
    return retry === null || this.clock.now() >= Date.parse(retry.dueAt);
  }

  /** Whether a step that failed for this ACDC v2 Grant is due again. */
  private isRetryDue(said: string): boolean {
    return (["evidence", "iss", "rev"] as const).some((step) =>
      this.cdb.retries.get([step, said]) !== null && this.isDue(step, said)
    );
  }

  /** Count a try that failed now with the failures stored before it. */
  private failedTry(step: VerifierStep, said: string, reason: string): FailedTry {
    const previous = this.cdb.retries.get([step, said]), failedAt = makeNowIso8601(new Date(this.clock.now()));
    return {
      step,
      said,
      failures: (previous?.failures ?? 0) + 1,
      reason,
      firstFailedAt: previous?.firstFailedAt ?? failedAt,
      failedAt,
    };
  }

  /** Whether a try failed at the end of its step's window or later, so that no other follows. */
  private isWindowOver(failed: FailedTry): boolean {
    return Date.parse(failed.failedAt) >= this.windowEndsAt(failed);
  }

  /** When the window of a step ends, in epoch milliseconds. */
  private windowEndsAt({ step, firstFailedAt }: FailedTry): number {
    const windowMs = step === "evidence" ? this.evidenceWindowMs : this.webhookWindowMs;
    return Date.parse(firstFailedAt) + windowMs;
  }

  /** Store when a step that failed is tried again: after 1 s, doubling to 5 minutes, and last when its window ends. */
  private postpone(failed: FailedTry): void {
    const { step, said, failures, reason, firstFailedAt, failedAt } = failed;
    const dueAt = Math.min(Date.parse(failedAt) + retryWaitMs(failures), this.windowEndsAt(failed));
    this.cdb.retries.pin([step, said], {
      failures,
      reason,
      firstFailedAt,
      dueAt: makeNowIso8601(new Date(dueAt)),
    });
  }

  /** Forget the failures of a step that succeeded or is not wanted any more. */
  private forgetRetry(step: VerifierStep, said: string): void {
    if (this.cdb.retries.get([step, said]) !== null) this.cdb.retries.rem([step, said]);
  }

  /** Try one webhook and store what came of it: delivered, to be tried again, or given up. */
  private *post(delivery: WebhookDelivery, result: VerifierAgentProcessResult): Operation<void> {
    const { action, said, admittedAt, creder, payload } = delivery;
    const outcome = yield* postWebhook(this.http, this.clock, this.hook, payload);
    if (outcome.kind === "delivered") {
      this.forgetRetry(action, said);
      this.readyWebhooks(action).rem([said, admittedAt]);
      (action === "iss" ? this.cdb.ack : this.cdb.rack).pin([said], creder);
      result.webhooksSent += 1;
      return;
    }
    this.deliveryFailed(delivery, { status: outcome.status, reason: outcome.reason }, result);
  }

  /** Store that a try of a webhook failed: it is tried again, or it ends as a dead letter. */
  private deliveryFailed(
    delivery: WebhookDelivery,
    failure: VerifierWebhookFailure,
    result: VerifierAgentProcessResult,
  ): void {
    result.webhooksFailed += 1;
    const failed = this.failedTry(delivery.action, delivery.said, failure.reason);
    if (this.isWindowOver(failed)) {
      this.giveUp(delivery, failed, failure);
      result.webhooksDeadLettered += 1;
    } else this.postpone(failed);
  }

  /** Turn a ready webhook into a dead letter, in one transaction: it is never neither and never both. */
  private giveUp(delivery: WebhookDelivery, failed: FailedTry, lastFailure: VerifierWebhookFailure): void {
    const { action, said, admittedAt, creder, grants, payload } = delivery;
    const { failures, firstFailedAt, failedAt } = failed;
    this.cdb.transaction(() => {
      this.cdb.dead.pin([action, said, admittedAt], {
        action,
        credential: requireString(creder.said, "credential SAID"),
        grants,
        payload,
        failures,
        firstFailedAt,
        deadLetteredAt: failedAt,
        lastFailure,
      });
      this.readyWebhooks(action).rem([said, admittedAt]);
      this.forgetRetry(action, said);
    });
  }

  /** Whether a webhook of this ACDC v2 Grant was given up, which ends the work on that Grant. */
  private hasDeadLetter(grantSaid: string): boolean {
    return this.grantsGivenUp("iss", grantSaid).size > 0 || this.grantsGivenUp("rev", grantSaid).size > 0;
  }

  /**
   * Whether the webhook of a credential was given up for every Grant held that presents it. A Grant that came later is
   * a new presentation, which is reported anew.
   */
  private isGivenUp(action: VerifierWebhookAction, credentialSaid: string): boolean {
    const givenUp = this.grantsGivenUp(action, credentialSaid);
    return givenUp.size > 0 && this.grantsPresenting(credentialSaid).every((said) => givenUp.has(said));
  }

  /** The Grants that the dead letters of one ready-row SAID reported. */
  private grantsGivenUp(action: VerifierWebhookAction, said: string): Set<string> {
    const deadLetters = [...this.cdb.dead.getTopItemIter([action, said, ""])];
    return new Set(deadLetters.flatMap(([, { grants }]) => grants));
  }

  /** Avoid duplicate presentation work already pending, ready, acknowledged or given up. */
  private hasQueuedOrSent(said: string): boolean {
    return this.cdb.iss.get([said]) !== null || this.hasReadyOrSent(said);
  }

  /** Whether the presentation webhook of a credential or v2 Grant is ready, was acknowledged or was given up. */
  private hasReadyOrSent(said: string): boolean {
    return this.cdb.ack.get([said]) !== null || this.hasReady(this.cdb.recv, said) || this.isGivenUp("iss", said);
  }

  /** Forget a presentation that is not to be delivered. */
  private dropPresentation(said: string): void {
    this.cdb.iss.rem([said]);
    this.cdb.recv.trim([said]);
    this.forgetRetry("iss", said);
  }

  /** Avoid duplicate revocation work already pending, ready, acknowledged or given up. */
  private hasRevocationQueuedOrSent(said: string): boolean {
    return this.cdb.rev.get([said]) !== null
      || this.cdb.rack.get([said]) !== null
      || this.hasReady(this.cdb.revk, said)
      || this.isGivenUp("rev", said);
  }

  /** Require an accepted grant for this credential before recovering its revocation notification. */
  private hasAcceptedGrantForCredential(said: string): boolean {
    return this.grantsPresenting(said).length > 0;
  }

  /** SAIDs of the accepted Grants held that present a credential, without those that ended because evidence failed. */
  private grantsPresenting(credentialSaid: string): string[] {
    const grants: string[] = [];
    for (const [, grant] of this.hby.db.exns.getTopItemIter()) {
      const isPresenting = grant.route === IPEX_GRANT_ROUTE && credentialSaidFromGrant(grant) === credentialSaid;
      if (isPresenting && grant.said && !this.hasEvidenceFailed(grant.said)) grants.push(grant.said);
    }
    return grants;
  }

  /** Look up existing ready work by credential without consuming another delivery record. */
  private hasReady(
    db: VerifierCueBaser["recv"] | VerifierCueBaser["revk"],
    said: string,
  ): boolean {
    for (const [keys] of db.getTopItemIter([said, ""])) {
      if (keys[0] === said) {
        return true;
      }
    }
    return false;
  }

  /**
   * Compare workflow age against the injected epoch clock.
   * Only a queued row that still lacks evidence expires, and a later pass queues it again. A ready webhook does not.
   *
   * @param dater Persisted local workflow admission time encoded as a CESR Dater.
   * @returns True once timeoutMs has elapsed on the injected clock.
   */
  private expired(dater: Dater): boolean {
    return this.clock.now() >= this.expiresAt(dater);
  }

  /** When a workflow row admitted at `dater` expires, in epoch milliseconds. */
  private expiresAt(dater: Dater): number {
    return new Date(dater.dts).getTime() + this.timeoutMs;
  }
}

/** How long a step waits after its `failures`th failure: 1 s, doubling to 5 minutes. */
function retryWaitMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
}

/** Read the existing legacy Reger observer state; this application does not interpret ACDC v2 registries. */
function credentialState(reger: Reger, creder: SerderACDC): VcStateRecordShape | null {
  const regk = creder.regid;
  const said = creder.said;
  if (!regk || !said) {
    return null;
  }
  const tever = reger.tevers.get(regk);
  if (!isRecord(tever) || typeof tever.vcState !== "function") {
    return null;
  }
  return (tever.vcState as (vcid: string) => VcStateRecordShape | null)(said);
}

/** Whether a credential's registry state says that it was revoked; not when the state is unknown. */
function isRevoked(state: VcStateRecordShape | null): state is VcStateRecordShape {
  return state?.et === Ilks.rev || state?.et === Ilks.brv;
}

/**
 * Encode a local workflow timestamp from the same epoch-millisecond source used for expiry.
 *
 * @param now Local epoch milliseconds from the injected verifier clock.
 * @returns CESR Dater used for durable workflow admission, not the signed protocol timestamp.
 */
function nowDater(now: number): Dater {
  return new Dater({ dts: makeNowIso8601(new Date(now)) });
}

/** Refuse absent signed identifiers before writing workflow coordinates. */
function requireString(value: string | null, label: string): string {
  if (!value) {
    throw new ValidationError(`Missing ${label}.`);
  }
  return value;
}

/** Narrow structural provider/attribute data at the public protocol boundary. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A pass that has done nothing yet. */
function noResult(): VerifierAgentProcessResult {
  return {
    grantsQueued: 0,
    revocationsQueued: 0,
    presentationsReady: 0,
    revocationsReady: 0,
    webhooksSent: 0,
    webhooksFailed: 0,
    webhooksDeadLettered: 0,
    evidenceFailed: 0,
    rejected: 0,
  };
}
