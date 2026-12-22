/**
 * Sally-like verifier agent pipeline.
 *
 * Source of truth:
 * - accepted `/ipex/grant` EXNs in `Baser.exns`
 * - embedded credential/TEL/KEL artifacts in `Baser.epath`
 * - saved credentials and TEL state in `Reger`
 *
 * A pass runs when a packet says that evidence was accepted, or at a time the agent holds: a webhook's next try, the
 * expiry of a queued row, or the next fetch of a v2 credential's registry state from its observer.
 *
 * `Notifier` rows are intentionally not consumed here; they remain operator
 * visibility, matching the roadmap contract.
 */

import { Dater, Ilks, Prefixer, SerderACDC, type Versionage, Vrsn_1_0 } from "cesr-ts";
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
import type { AcdcV2Verifier } from "./acdc-v2.ts";
import type { VerifierCueBaser } from "./cue-store.ts";
import { validateCredential, type VerifierBusinessValidator } from "./policy.ts";
import { postWebhook, type VerifierWebhookBody, webhookBody } from "./webhook.ts";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** How long after one fetch of a v2 credential's registry state the next one follows, in milliseconds. */
const DEFAULT_OBSERVE_INTERVAL_MS = 1_000;
/** Wait before a refused webhook is tried again, in milliseconds: the first one, and the one the doubling stops at. */
const WEBHOOK_RETRY_BASE_MS = 1_000;
const WEBHOOK_RETRY_MAX_MS = 60_000;

/** The tries of one webhook that were refused, and when the next one is due. */
interface WebhookRetry {
  failures: number;
  dueAt: number;
}

export interface VerifierAgentProcessResult {
  grantsQueued: number;
  revocationsQueued: number;
  presentationsReady: number;
  revocationsReady: number;
  webhooksSent: number;
  webhooksFailed: number;
  /** Business-policy refusals in this pass; accepted protocol evidence remains valid and saved. */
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
  /** Local workflow expiry window in milliseconds. */
  timeoutMs?: number;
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
  /** Existing workflow expiry window; elapsed time is measured by the injected clock. */
  readonly timeoutMs: number;
  /** Schema-specific business checks copied from configuration at construction. */
  readonly validators: Record<string, VerifierBusinessValidator>;
  /** Reject credentials without a configured schema validator when explicitly enabled. */
  readonly requireKnownSchemas: boolean;
  readonly acdcV2?: AcdcV2Verifier;
  readonly observeIntervalMs: number;
  /** v1 Grants whose artifacts this process has taken in; what they lacked waits in the ordinary escrows. */
  private readonly takenIn = new Set<string>();
  /** Refused webhooks by action and workflow key. In memory: after a restart each is tried at once. */
  private readonly retries = new Map<string, WebhookRetry>();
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
   * @param options Webhook URL, child genus, expiry window (default ten minutes), and known-schema policy.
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
    result.grantsQueued += yield* this.scanAcceptedGrants();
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
    result.grantsQueued += yield* this.scanAcceptedGrants();
    yield* this.processAcdcV2Grants(result);
    yield* this.protocol.processEscrowsOnce();
    yield* this.deliver(result);
    return result;
  }

  /** The times this agent holds: webhooks' next tries, queued rows' expiries, the next observer fetch. */
  private *dueTimes(): Generator<number> {
    for (const [, dater] of this.cdb.iss.getTopItemIter()) yield this.expiresAt(dater);
    for (const [, dater] of this.cdb.rev.getTopItemIter()) yield this.expiresAt(dater);
    for (const { dueAt } of this.retries.values()) yield dueAt;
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
    result.webhooksSent += yield* this.processReady(this.cdb.recv, "iss", result);
    result.webhooksSent += yield* this.processReady(this.cdb.revk, "rev", result);
  }

  /**
   * Settle grant artifacts before queuing their verified credentials for webhook delivery. A Grant whose evidence
   * is incomplete is passed over: the packet for its credential brings the agent back.
   *
   * @returns Number of newly queued presentations after artifact intake and verification.
   */
  private *scanAcceptedGrants(): Operation<number> {
    let queued = 0;
    for (const [, grant] of this.hby.db.exns.getTopItemIter()) {
      if (grant.route !== IPEX_GRANT_ROUTE || !grant.said || grant.pvrsn.major === 2) {
        continue;
      }
      const credentialSaid = credentialSaidFromGrant(grant);
      if (!credentialSaid || this.hasQueuedOrSent(credentialSaid)) {
        continue;
      }

      if (!this.takenIn.has(grant.said)) {
        yield* processCredentialPresentationArtifacts(
          this.protocol,
          storedGrantArtifacts(this.hby, grant, this.gvrsn),
        );
        this.takenIn.add(grant.said);
      }
      const creder = this.reger.creds.get([credentialSaid]);
      if (!creder) continue;
      const issuer = requireString(creder.issuer, "credential issuer");
      this.cdb.snd.pin([credentialSaid], new Prefixer({ qb64: issuer }));
      this.cdb.iss.pin([credentialSaid], nowDater(this.clock.now()));
      queued += 1;
    }
    return queued;
  }

  /** ACDC v2 work is keyed by exact Grant, preserving distinct retained partial/full views in the existing tables. */
  private *processAcdcV2Grants(result: VerifierAgentProcessResult): Operation<void> {
    if (!this.acdcV2) return;
    const now = this.clock.now(), isObservationDue = this.observeAt === null || now >= this.observeAt;
    if (isObservationDue) this.observeAt = null;
    for (const [, grant] of this.hby.db.exns.getTopItemIter()) {
      if (grant.route !== IPEX_GRANT_ROUTE || grant.pvrsn.major !== 2 || !grant.said) continue;
      const said = grant.said;
      if (this.cdb.rack.get([said])) continue;
      // A packet may bring the agent here early: an observer is asked at the interval, for a new Grant, or for a
      // webhook to be tried again, which needs a current observation.
      if (!isObservationDue && this.observed.has(said) && !this.isRetryDue(said)) continue;
      this.observed.add(said);
      this.observeAt ??= now + this.observeIntervalMs;
      if (!this.hasQueuedOrSent(said)) {
        this.cdb.iss.pin([said], nowDater(this.clock.now()));
        result.grantsQueued++;
      }
      const verification = yield* this.acdcV2.verifyCurrent(said), creder = verification.credential;
      if (verification.kind === "missing") continue;
      if (verification.kind === "refused" || !creder) {
        this.cdb.iss.rem([said]);
        this.cdb.recv.trim([said]);
        result.rejected++;
        continue;
      }
      const action = verification.kind === "revoked" ? "rev" : "iss";
      if (action === "rev" && !this.cdb.ack.get([said])) {
        this.cdb.iss.rem([said]);
        this.cdb.recv.trim([said]);
        result.rejected++;
        continue;
      }
      if (action === "iss" && this.cdb.ack.get([said])) continue;
      if (
        action === "iss"
        && validateCredential(creder, this.validators, { hby: this.hby, reger: this.reger }, this.requireKnownSchemas)
      ) {
        this.cdb.iss.rem([said]);
        result.rejected++;
        continue;
      }
      const ready = action === "iss" ? this.cdb.recv : this.cdb.revk;
      const waiting = [...ready.getTopItemIter([said, ""])][0];
      const dater = this.cdb.iss.get([said])
        ?? (waiting ? new Dater({ qb64: waiting[0][1] }) : nowDater(this.clock.now()));
      if (this.expired(dater)) {
        this.cdb.iss.rem([said]);
        ready.trim([said]);
        this.retries.delete(retryKey(action, said));
        continue;
      }
      ready.pin([said, dater.qb64], creder);
      this.cdb.snd.pin([said], new Prefixer({ qb64: creder.issuer! }));
      this.cdb.iss.rem([said]);
      if (action === "iss") result.presentationsReady++;
      else result.revocationsReady++;
      const payload = webhookBody(creder, action, null);
      payload.data.grant = said;
      payload.data.presenter = grant.pre;
      payload.data.verifier = this.acdcV2.hab.pre;
      payload.data.observations = verification.observations;
      if (!this.isWebhookDue(action, said)) continue;
      if (yield* this.post(action, said, dater, payload)) {
        ready.rem([said, dater.qb64]);
        (action === "iss" ? this.cdb.ack : this.cdb.rack).pin([said], creder);
        result.webhooksSent++;
      } else result.webhooksFailed++;
    }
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
      if (!state || (state.et !== Ilks.rev && state.et !== Ilks.brv)) {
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
      if (state.et === Ilks.rev || state.et === Ilks.brv) {
        this.cdb.iss.rem([said]);
        continue;
      }
      const rejection = validateCredential(
        creder,
        this.validators,
        { hby: this.hby, reger: this.reger },
        this.requireKnownSchemas,
      );
      if (rejection) {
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
      if (!state || state.et === Ilks.iss || state.et === Ilks.bis) {
        continue;
      }
      if (state.et === Ilks.rev || state.et === Ilks.brv) {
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

  /** Deliver each ready webhook before recording success or applying its expiry policy. */
  private *processReady(
    db: VerifierCueBaser["recv"] | VerifierCueBaser["revk"],
    action: "iss" | "rev",
    result: VerifierAgentProcessResult,
  ): Operation<number> {
    let sent = 0;
    for (const [keys, creder] of [...db.getTopItemIter()]) {
      const [said, daterQb64] = keys;
      if (said && this.hby.db.exns.get([said])?.pvrsn.major === 2) continue;
      if (!said || !daterQb64) {
        continue;
      }

      let state: VcStateRecordShape | null = null;
      if (action === "rev") state = credentialState(this.reger, creder);
      if (!this.isWebhookDue(action, said)) continue;
      const dater = new Dater({ qb64: daterQb64 });
      const accepted = yield* this.post(action, said, dater, webhookBody(creder, action, state));
      if (accepted) {
        db.rem([said, daterQb64]);
        if (action === "iss") {
          this.cdb.ack.pin([said], creder);
        } else {
          this.cdb.rack.pin([said], creder);
        }
        sent += 1;
        continue;
      }

      result.webhooksFailed += 1;
      if (this.expired(dater)) {
        db.rem([said, daterQb64]);
        this.retries.delete(retryKey(action, said));
      }
    }
    return sent;
  }

  /** Whether a webhook may be tried now: never tried here, or the wait after its last refusal is over. */
  private isWebhookDue(action: "iss" | "rev", said: string): boolean {
    const retry = this.retries.get(retryKey(action, said));
    return retry === undefined || this.clock.now() >= retry.dueAt;
  }

  /** Whether a webhook that was refused for `said` is due again. */
  private isRetryDue(said: string): boolean {
    return (["iss", "rev"] as const).some((action) =>
      this.retries.has(retryKey(action, said)) && this.isWebhookDue(action, said)
    );
  }

  /** Try one webhook, and after a refusal set its next try: 1 s, doubling to 60 s, but not past the row's expiry. */
  private *post(
    action: "iss" | "rev",
    said: string,
    dater: Dater,
    payload: VerifierWebhookBody,
  ): Operation<boolean> {
    const key = retryKey(action, said);
    if (yield* postWebhook(this.http, this.clock, this.hook, payload)) {
      this.retries.delete(key);
      return true;
    }
    const failures = (this.retries.get(key)?.failures ?? 0) + 1;
    const waitMs = Math.min(WEBHOOK_RETRY_BASE_MS * 2 ** (failures - 1), WEBHOOK_RETRY_MAX_MS);
    this.retries.set(key, { failures, dueAt: Math.min(this.clock.now() + waitMs, this.expiresAt(dater)) });
    return false;
  }

  /** Avoid duplicate presentation work already pending, ready or acknowledged. */
  private hasQueuedOrSent(said: string): boolean {
    return this.cdb.iss.get([said]) !== null
      || this.cdb.ack.get([said]) !== null
      || this.hasReady(this.cdb.recv, said);
  }

  /** Avoid duplicate revocation work already pending, ready or acknowledged. */
  private hasRevocationQueuedOrSent(said: string): boolean {
    return this.cdb.rev.get([said]) !== null
      || this.cdb.rack.get([said]) !== null
      || this.hasReady(this.cdb.revk, said);
  }

  /** Require an accepted grant for this credential before recovering its revocation notification. */
  private hasAcceptedGrantForCredential(said: string): boolean {
    for (const [, grant] of this.hby.db.exns.getTopItemIter()) {
      if (grant.route === IPEX_GRANT_ROUTE && credentialSaidFromGrant(grant) === said) {
        return true;
      }
    }
    return false;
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
   * Ready work is attempted before expiry is checked after refusal. Expiry removes
   * that ready row; it is not a permanent tombstone preventing later rediscovery.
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
    rejected: 0,
  };
}

/** Key of one webhook's refused tries. */
function retryKey(action: "iss" | "rev", said: string): string {
  return `${action}:${said}`;
}
